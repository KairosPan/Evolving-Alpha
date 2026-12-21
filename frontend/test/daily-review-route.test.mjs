import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDailyReviewService } from "../daily-review-service.mjs";
import { createLineService } from "../line-service.mjs";
import { createWorkbenchServer } from "../server.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";

async function serve(t, options = {}) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  let closed = false;
  const close = () => (closed ? Promise.resolve() : new Promise((res) => { closed = true; server.close(res); }));
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  const call = async (method, path, { token = requestToken, headers = {}, body } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(token ? { "X-Workbench-Token": token } : {}), ...headers }, body });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, allow: res.headers.get("allow") };
  };
  return { base, call, close };
}

async function tempStore(t) {
  const tmp = await mkdtemp(join(tmpdir(), "review-route-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  return createStore({ dir: join(tmp, "workbench") });
}

// A stand-in for the review service that counts what the server asks of it.
function fakeReview() {
  const seen = { status: 0, run: 0, start: 0, stop: 0 };
  const answer = (pending) => ({ review: null, pending, schedule: { time: "07:30", timeZone: "America/New_York" } });
  return {
    seen,
    status: () => (seen.status++, answer({ date: "2026-12-07", dueAt: "2026-12-07T12:30:00.000Z", message: null, retrying: false })),
    run: async () => (seen.run++, answer(null)),
    start: () => seen.start++,
    stop: () => seen.stop++,
  };
}

test("GET /api/review answers the review's state; POST /api/review/run is a write, takes no body and runs it", async (t) => {
  const review = fakeReview();
  const { call } = await serve(t, { review });
  const state = await call("GET", "/api/review", { token: null });
  assert.equal(state.status, 200);
  assert.deepEqual(state.data.pending, { date: "2026-12-07", dueAt: "2026-12-07T12:30:00.000Z", message: null, retrying: false });

  assert.equal((await call("POST", "/api/review/run", { token: null })).status, 403);
  assert.equal((await call("POST", "/api/review/run", { token: "0".repeat(64) })).status, 403);
  assert.equal((await call("POST", "/api/review/run", { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await call("POST", "/api/review/run", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const withBody = await call("POST", "/api/review/run", { headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.deepEqual([withBody.status, withBody.data.error.message], [400, "复盘不用带内容。"]);
  assert.equal(review.seen.run, 0, "nothing ran for a refused request");

  const ran = await call("POST", "/api/review/run");
  assert.deepEqual([ran.status, ran.data.pending, review.seen.run], [200, null, 1]);

  assert.deepEqual([(await call("PUT", "/api/review")).status, (await call("GET", "/api/review/run")).status], [405, 405]);
  assert.equal((await call("GET", "/api/review/run")).allow, "POST");
  assert.equal((await call("GET", "/api/review?date=2026-12-07")).status, 400);
  assert.equal((await call("POST", "/api/review/run?force=1")).status, 400);
  assert.deepEqual([review.seen.start, review.seen.stop], [0, 0], "a server built without autoReview never starts the timer");
});

test("with autoReview the timer starts when the server listens and stops when it closes", async (t) => {
  const review = fakeReview();
  const { close } = await serve(t, { review, autoReview: true });
  assert.deepEqual([review.seen.start, review.seen.stop], [1, 0]);
  await close();
  assert.deepEqual([review.seen.start, review.seen.stop], [1, 1]);
});

test("a review run through the server: the lines service adds the line's theme to the list the theme routes serve", async (t) => {
  const store = await tempStore(t);
  const seed = [{ id: "old", name: "旧题材", description: "", index: null, cores: [{ symbol: "sz000001", name: "平安银行", role: "龙头" }], followers: [], universeNote: "" }];
  const themes = createThemesService({ store, seed, resolveNames: async () => new Map() });
  const stocks = ["sz000555", "sz002195", "sz003005"].map((symbol, i) =>
    ({ symbol, name: `名${i}`, changePercent: 10, streak: i === 0 ? 3 : 1, brokenCount: 0, firstSealTime: 93000 + i, industry: "IT服务Ⅱ", reasons: ["量子科技"] }));
  const lines = createLineService({ store, themes, reasons: { reasonsFor: async () => new Map() }, now: () => new Date("2026-12-07T08:00:00Z") });
  await lines.decide([
    { kind: "line.create", line: { id: "l1", name: "量子科技", catalyst: "", events: [], links: [], pending: false } },
    { kind: "tag.bind", tag: "量子科技", lineId: "l1" },
  ], { by: "owner", run: null, why: "" });
  const review = createDailyReviewService({
    store, themes, lines, log() {}, timeZone: "America/New_York",
    now: () => new Date("2026-12-07T08:00:00Z"), // after Monday's close, before 07:30 in New York
    fetchPoolImpl: async () => ({ total: 3, received: 3, truncated: false, quoteDate: "2026-12-07", stocks }),
  });
  const { call } = await serve(t, { store, themes, review });
  const before = await call("GET", "/api/review");
  assert.deepEqual([before.data.review, before.data.pending.date, before.data.pending.message], [null, "2026-12-07", null]);

  const ran = await call("POST", "/api/review/run");
  assert.equal(ran.status, 200);
  assert.equal(ran.data.review.headline, "主线：量子科技（龙头 名0 3 板，涨停 3 家）；加了 1 个题材：量子科技");
  assert.equal(ran.data.pending, null);
  const listed = (await call("GET", "/api/themes")).data.themes;
  assert.deepEqual(listed.map((item) => item.id), ["old", "line-l1"]);
  assert.deepEqual(listed[0], seed[0]);
  assert.equal((await call("GET", "/api/review")).data.review.date, "2026-12-07");
});

test("the server's own review service looks at the pool through the server's strongest service, the one the page reads", async (t) => {
  const store = await tempStore(t);
  // Monday is reviewed, so asking by hand on Tuesday morning reads no pool by date: only the look is left to do.
  store.appendLine("reviews.jsonl", { v: 1, date: "2026-12-07", headline: "没有新主线", text: "2026-12-07 收盘复盘" });
  const members = ["sz000555", "sz002195", "sz003005"].map((symbol, i) =>
    ({ symbol, name: `名${i}`, changePercent: 10, streak: i === 0 ? 3 : 1, brokenCount: 0, firstSealTime: 93000 + i, industry: "IT服务Ⅱ" }));
  let asked = 0;
  const strongest = { snapshot: async () => (asked++, { date: "2026-12-08", state: "ok", receivedAt: "2026-12-08T02:00:00.000Z", total: 3,
    truncated: false, message: null, groups: [{ industry: "IT服务Ⅱ", limitUpCount: 3, leader: members[0], members }] }) };
  // Pool pages of its own, so no limit-up reasons are asked of Tonghuashun for the look.
  const refuse = async () => { throw new Error("no pool in tests"); };
  const { call } = await serve(t, { store, strongest, poolFetchers: { up: refuse, market: refuse }, now: () => new Date("2026-12-08T02:00:30Z") }); // Tuesday 10:00 in Beijing
  const ran = await call("POST", "/api/review/run");
  assert.equal(asked, 1);
  assert.deepEqual([ran.data.review.date, ran.data.live.date, ran.data.live.live, ran.data.live.headline],
    ["2026-12-07", "2026-12-08", true, "按行业看：IT服务Ⅱ"]);
  assert.equal(ran.data.live.basis, "industry");
  assert.equal((await call("GET", "/api/review")).data.live.at, "2026-12-08T02:00:00.000Z");
  await call("GET", "/api/market/strongest");
  assert.equal(asked, 2, "the page's view asks the same service");
  assert.deepEqual((await call("GET", "/api/themes")).data.themes.map((item) => item.id), ["yang", "robotics", "media", "lighting"]);
});

test("the server builds its own review service on the workbench's data, at 07:30 unless LUNHUI_REVIEW_TIME says otherwise", async (t) => {
  const saved = process.env.LUNHUI_REVIEW_TIME;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_REVIEW_TIME : (process.env.LUNHUI_REVIEW_TIME = saved)));
  delete process.env.LUNHUI_REVIEW_TIME;
  const first = await serve(t, { store: await tempStore(t), now: () => new Date("2026-12-07T08:00:00Z") });
  const { data } = await first.call("GET", "/api/review");
  assert.deepEqual([data.review, data.pending.date, data.schedule.time], [null, "2026-12-07", "07:30"]);

  process.env.LUNHUI_REVIEW_TIME = "off";
  const off = await serve(t, { store: await tempStore(t), now: () => new Date("2026-12-07T08:00:00Z") });
  assert.equal((await off.call("GET", "/api/review")).data.schedule, null);
});

test("GET /api/review/<date> answers that day's review; a date that is not a day is refused", async (t) => {
  const asked = [];
  const review = {
    status: () => ({ review: null, live: null, pending: null, schedule: null }),
    reviewOf: (date) => {
      asked.push(date);
      if (date === "2026-02-30") throw new RangeError("日期不对。");
      return { date, review: { date, headline: "主线：通用设备", text: "…" }, live: null };
    },
    start() {}, stop() {},
  };
  const { call } = await serve(t, { review, store: await tempStore(t) });
  const ok = await call("GET", "/api/review/2026-12-07");
  assert.deepEqual([ok.status, ok.data.review.headline], [200, "主线：通用设备"]);
  // With nothing in the lines ledger the day has no changes; the model's count starts at 0.
  assert.deepEqual([ok.data.changes, ok.data.model.runs, ok.data.model.max], [[], 0, 8]);
  assert.equal((await call("GET", "/api/review/2026-02-30")).status, 400);
  assert.equal((await call("POST", "/api/review/2026-12-07")).status, 405);
  assert.deepEqual(asked, ["2026-12-07", "2026-02-30"]);
});

test("GET /api/review/<date> carries the day's new words, read against the list and the ledger; a failing reader leaves them null", async (t) => {
  const review = { status: () => ({}), reviewOf: (date) => ({ date, review: null, live: null }), start() {}, stop() {} };
  const seen = [];
  const newWords = {
    viewOf: (date, context) => {
      seen.push({ date, themes: Array.isArray(context.themes), ledger: context.state?.tags instanceof Map });
      if (date === "2026-12-15") throw new Error("坏了");
      return { date, header: "盘后新词（…）：", items: [] };
    },
    start() {}, stop() {},
  };
  const { call } = await serve(t, { review, newWords, store: await tempStore(t) });
  const ok = await call("GET", "/api/review/2026-12-16");
  assert.deepEqual(ok.data.newWords, { date: "2026-12-16", header: "盘后新词（…）：", items: [] });
  assert.deepEqual(seen[0], { date: "2026-12-16", themes: true, ledger: true });
  const broken = await call("GET", "/api/review/2026-12-15");
  assert.deepEqual([broken.status, broken.data.newWords], [200, null]);
});

test("with autoNewWords the new words' timer starts when the server listens and stops when it closes", async (t) => {
  const seen = { start: 0, stop: 0 };
  const newWords = { viewOf: () => null, start: () => seen.start++, stop: () => seen.stop++ };
  const { close } = await serve(t, { newWords, autoNewWords: true });
  assert.deepEqual(seen, { start: 1, stop: 0 });
  await close();
  assert.deepEqual(seen, { start: 1, stop: 1 });
});

test("GET /api/review carries the market line's new words of the day it shows; the 复盘 day's view gets where each word went", async (t) => {
  const review = { status: () => ({ review: { date: "2026-12-16" }, live: null }), reviewOf: (date) => ({ date, review: { date }, live: null }), dueAt: () => Date.parse("2026-12-16T20:30:00+08:00"), start() {}, stop() {} };
  const contexts = [];
  const newWords = {
    viewOf: (date, context) => { contexts.push(context); return { date }; },
    lineOf: (date, context) => { contexts.push(context); return date === "2026-12-16" ? "盘后新词：JEPA（3 家，模型还没认出去向）" : null; },
    start() {}, stop() {},
  };
  const { call } = await serve(t, { review, newWords, store: await tempStore(t) });
  const state = await call("GET", "/api/review");
  assert.deepEqual(state.data.newWords, { date: "2026-12-16", line: "盘后新词：JEPA（3 家，模型还没认出去向）" });
  await call("GET", "/api/review/2026-12-16");
  for (const context of contexts) {
    assert.equal(context.handed, true);
    assert.equal(context.due, "20:30");
    assert.ok(context.origins instanceof Map);
  }
});

test("the new words' context carries the two themes to delete; deleting a theme makes no waiting word’s theme (a waiting word's theme is made at the next look on the main tier)", async (t) => {
  const review = { status: () => ({ review: { date: "2026-12-16" }, live: null }), reviewOf: (date) => ({ date, review: { date }, live: null }), start() {}, stop() {} };
  const contexts = [];
  const newWords = { viewOf: (date, context) => { contexts.push(context); return { date }; }, lineOf: () => null, start() {}, stop() {} };
  const store = await tempStore(t);
  const themes = createThemesService({ store, seed: [{ id: "auto-x", name: "旧", description: "", index: null, cores: [{ symbol: "sh600001", name: "甲", role: "领涨" }], followers: [], universeNote: "" }] });
  const real = createLineService({ store, themes, reasons: null });
  let filled = 0;
  const spare = [{ themeId: "auto-x", name: "旧", last: null }];
  const lines = { ...real, spareThemes: (date) => (date === "2026-12-16" ? spare : []), fillNewWords: async () => { filled += 1; } };
  const { call } = await serve(t, { review, newWords, store, themes, lines });
  await call("GET", "/api/review/2026-12-16");
  assert.deepEqual(contexts[0].spare, spare);
  assert.equal((await call("DELETE", "/api/themes/auto-x")).status, 204);
  assert.equal(filled, 0);
});

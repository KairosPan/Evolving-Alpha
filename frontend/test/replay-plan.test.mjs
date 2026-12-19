import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { book, instant, quoteLine } from "./fixtures/paper-books.mjs";
import { bookIds, evidenceFor, goodPlan } from "./fixtures/plan-fixtures.mjs";
import { replayPlan } from "../scripts/replay-plan.mjs";
import { replayFirstTouch } from "../scripts/replay-tape.mjs";

const SCRIPT = new URL("../scripts/replay-plan.mjs", import.meta.url).pathname;
const TODAY = "2026-12-21";
// The account writes its records' times as UTC ISO strings.
const utc = (clock) => instant(clock).toISOString();

/** One tape line of the books, asked at their quote time. */
function tapeLine(at, books) {
  return { v: 1, at: instant(at).toISOString(), ms: 40, symbols: books.map((b) => b.symbol), text: books.map(quoteLine).join("\n") };
}

// 凯撒旅业: previous close 3.07, limit up 3.38.
const kaisa = (at, fields = {}) => book({ at, last: 310, bids: [[309, 10_000]], asks: [[310, 10_000]], ...fields });
const atLimit = (at) => kaisa(at, { last: 336, bids: [[336, 1_000]], asks: [[338, 50_000]] });
// In the opening auction at the limit with a 9,304 万 seal; 首开股份 (limit up 4.09) at `price`.
const kaisaSealed = (at) => kaisa(at, { last: 307, open: 0, volume: 0, bids: [[338, 110_200], [0, 27_527_000]], asks: [[338, 110_200]] });
const shoukaiAuction = (at, price) => book({
  symbol: "sh600376", name: "首开股份", at, prev: 372, last: 372, open: 0, volume: 0, bids: [[price, 100_000], [0, 50_000]], asks: [[price, 100_000]],
});
// The 09:25 open of 凯撒 at `open`, 500,000 traded in the auction.
const kaisaOpen = (at, open) => kaisa(at, { last: open, open, volume: 500_000, bids: [[open - 1, 10_000]], asks: [[open, 10_000]] });

// The evidence as a file gives it back: the non-enumerable ids are gone (preflight S17).
const fromFile = (round, overrides = {}) => JSON.parse(JSON.stringify(evidenceFor({ round, ...overrides })));
const withBuy = (fields) => {
  const plan = goodPlan();
  plan.buys = [{ ...plan.buys[0], ...fields }];
  return plan;
};
const emptyPlan = () => ({ stance: { act: "空仓", why: "看不清，先不做。" }, buys: [], holds: [], skips: [] });

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "replay-plan-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a 打板 plan on a tape places at the first touch and fills as stage 1 matches", (t) => {
  const lines = [
    tapeLine("09:45:00", [kaisa("09:45:00")]),
    tapeLine("10:00:00", [atLimit("10:00:00")]),
    tapeLine("10:00:03", [atLimit("10:00:03")]),
  ];
  const plans = [{ at: "2026-12-18T20:42:00+08:00", round: "close", plan: goodPlan(), evidence: fromFile("close") }];
  const out = replayPlan(lines, plans, { store: scratch(t), bookIds });

  const [order] = out.orders;
  assert.equal(out.orders.length, 1);
  assert.equal(order.id, `${TODAY}:buy.p-20261221.v1-b1:1`);
  assert.equal(order.at, utc("10:00:00"), "placed on the first look at the limit");
  assert.deepEqual([order.priceCents, order.qty, order.how], [338, 8_800, "打板"]);

  // Stage 1's own replay of the same tape (replay-tape.mjs): the same first touch, the same fill.
  const [stage1] = replayFirstTouch(lines).results;
  assert.equal(stage1.firstTouchAt, "10:00:00");
  assert.equal(out.fills.reduce((n, f) => n + f.qty, 0), stage1.filled);
  assert.ok(out.fills.length > 0);
  for (const fill of out.fills) {
    assert.equal(fill.orderId, order.id);
    assert.equal(fill.priceCents, 338);
    assert.equal(fill.at, utc(stage1.filledAt));
    assert.equal(fill.how, stage1.how);
  }
  assert.deepEqual(out.entries.find((e) => e.entryId === "v1-b1").state, "placed");
  assert.deepEqual(out.versions.map((v) => [v.version, v.round]), [[1, "close"]]);
});

test("a 排板 plan goes in at 09:15 and is decided at 09:19:45", (t) => {
  const plan = withBuy({ method: "排板", params: {}, voidIf: [{ kind: "oneWord", symbol: "sh600376", is: true }] });
  const lines = [
    tapeLine("09:14:57", [kaisa("09:14:57", { open: 0, volume: 0 })]),
    tapeLine("09:15:00", [kaisaSealed("09:15:00"), shoukaiAuction("09:15:00", 380)]),
    tapeLine("09:17:00", [kaisaSealed("09:17:00"), shoukaiAuction("09:17:00", 400)]),
    tapeLine("09:19:45", [kaisaSealed("09:19:45"), shoukaiAuction("09:19:45", 409)]),
  ];
  const out = replayPlan(lines, [{ at: "2026-12-21T08:55:00+08:00", round: "pre", plan, evidence: fromFile("pre") }], { store: scratch(t), bookIds });

  const [order] = out.orders;
  assert.equal(out.orders.length, 1);
  assert.deepEqual([order.at, order.how, order.venue, order.priceCents, order.checkAt], [utc("09:15:00"), "排板", "auction", 338, "09:19:45"]);
  // At 09:17 nothing is decided yet; at 09:19:45 首开 is 一字 and the 排板 goes.
  assert.deepEqual(out.cancels.map((c) => [c.orderId, c.at, c.why]), [[order.id, utc("09:19:45"), "这一条的条件不再成立"]]);
  const entry = out.entries.find((e) => e.entryId === "v1-b1");
  assert.deepEqual([entry.state, entry.why], ["void", "09:19:45 作废条件成立：首开股份 一字开"]);
});

test("an auction-round version at 09:27 recalls the held 开盘买 it does not keep", (t) => {
  const plans = [
    { at: "2026-12-21T09:02:00+08:00", round: "pre", plan: withBuy({ method: "开盘买", params: { max: 8 } }), evidence: fromFile("pre") },
    { at: "2026-12-21T09:27:00+08:00", round: "auction", plan: emptyPlan(), evidence: fromFile("auction") },
  ];
  const lines = [
    tapeLine("09:25:30", [kaisaOpen("09:25:30", 330)]),
    tapeLine("09:26:30", [kaisaOpen("09:26:30", 330)]),
    tapeLine("09:28:00", [kaisaOpen("09:28:00", 330)]),
    tapeLine("09:30:00", [kaisaOpen("09:30:00", 330)]),
  ];
  const out = replayPlan(lines, plans, { store: scratch(t), bookIds });

  const [order] = out.orders;
  assert.equal(out.orders.length, 1, "v2 places nothing");
  assert.deepEqual([order.at, order.venue, order.releaseAt, order.priceCents], [utc("09:25:30"), "held", "09:30:00", 333]);
  assert.deepEqual(out.versions.map((v) => [v.version, v.round, v.at, v.recalled]), [
    [1, "pre", "2026-12-21T09:02:00+08:00", []],
    [2, "auction", "2026-12-21T09:27:00+08:00", [order.id]],
  ]);
  assert.deepEqual(out.cancels.map((c) => [c.orderId, c.at, c.why]), [[order.id, utc("09:27:00"), "换了新一版"]]);
  assert.deepEqual(out.fills, [], "the recalled order never went out at 09:30");
  assert.deepEqual(out.entries, [], "v2 has no entries");
});

test("--plans with a plan that fails the checks is refused before replaying", (t) => {
  const dir = scratch(t);
  const tape = join(dir, "tape.jsonl");
  writeFileSync(tape, `${JSON.stringify(tapeLine("10:00:00", [atLimit("10:00:00")]))}\n`);
  const good = { at: "2026-12-18T20:42:00+08:00", round: "close", plan: goodPlan(), evidence: fromFile("close") };
  const bad = { at: "2026-12-21T08:55:00+08:00", round: "pre", plan: withBuy({ symbol: "sz000001" }), evidence: fromFile("pre") };
  const plansFile = join(dir, "plans.json");
  writeFileSync(plansFile, JSON.stringify([good, bad]));
  const out = join(dir, "out.json");
  const store = join(dir, "store");

  const run = spawnSync(process.execPath, [SCRIPT, "--tape", tape, "--plans", plansFile, "--out", out], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /第 2 版/);
  assert.match(run.stderr, /sz000001 不在给你的证据里/);
  assert.equal(existsSync(out), false, "nothing written");

  // The function refuses the same way, before anything is written to its store.
  assert.throws(() => replayPlan([tapeLine("10:00:00", [atLimit("10:00:00")])], [good, bad], { store, bookIds }), /第 2 版.*sz000001/s);
  assert.equal(existsSync(store) ? readdirSync(store).length : 0, 0);
  // A version in at its round's deadline is not taken, as the server does not.
  const late = { at: "2026-12-21T09:29:00+08:00", round: "auction", plan: emptyPlan(), evidence: fromFile("auction") };
  assert.throws(() => replayPlan([], [good, late], { store, bookIds }), /第 2 版.*09:29:00/s);
  // --stage must be one of the eight stages.
  const staged = spawnSync(process.execPath, [SCRIPT, "--tape", tape, "--plans", plansFile, "--stage", "牛市"], { encoding: "utf8" });
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /--stage 要是/);
  // Evidence is required (preflight S17), and it must be for the tape's day.
  assert.throws(() => replayPlan([], [{ ...good, evidence: undefined }], { store, bookIds }), /第 1 版.*证据/s);
  assert.throws(() => replayPlan([tapeLine("10:00:00", [atLimit("10:00:00")])], [{ ...good, evidence: fromFile("close", { date: "2026-12-22" }) }], { store, bookIds }), /2026-12-22/);
});

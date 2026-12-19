import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { ACCOUNT_FILE, foldAccount, orderId } from "../paper-ledger.mjs";
import { createPaperAccount } from "../paper-account.mjs";
import { createPlanBook } from "../plan-ledger.mjs";
import { MAX_TRIES, createPlanExecutor } from "../plan-executor.mjs";
import { book, instant, look } from "./fixtures/paper-books.mjs";
import { cleanBuy, cleanPlan, versionRecord } from "./fixtures/plan-fixtures.mjs";
import { toIntent } from "../plan-contract.mjs";

const TODAY = "2026-12-21"; // the target day, a Monday
const FRIDAY = "2026-12-18";
const ORIGIN = "buy.p-20261221.v1-b1";
const EXITS = [{ kind: "noSeal" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];

// 凯撒旅业: previous close 3.07, limit up 3.38.
const kaisa = (at, fields = {}) => book({ at, last: 310, bids: [[309, 10_000]], asks: [[310, 10_000]], ...fields });
// Ask1 at the limit, the high below it (first seen here, any break would have been seen).
const atLimit = (at, fields = {}) => kaisa(at, { last: 336, bids: [[336, 1_000]], asks: [[338, 50_000]], ...fields });
const sealed = (at) => kaisa(at, { last: 338, high: 338, bids: [[338, 1_000_000]], asks: [] });
// The opening auction at `price`: 100,000 matched, 50,000 bids unmatched.
const auction = (at, price, matched = 100_000) =>
  kaisa(at, { last: 307, open: 0, volume: 0, bids: [[price, matched], [0, 50_000]], asks: [[price, matched]] });
// 首开股份: previous close 3.72.
const shoukai = (at, fields = {}) =>
  book({ symbol: "sh600376", name: "首开股份", at, prev: 372, last: 375, bids: [[374, 10_000]], asks: [[375, 10_000]], ...fields });

// 1,000 首开股份 bought on the Friday at 3.72, settled that day.
function fridayHolding() {
  const rec = (kind, id, clock, fields) => ({ v: 1, kind, id, at: `${FRIDAY}T${clock}+08:00`, date: FRIDAY, ...fields });
  const origin = "buy.p-20261218.e-sh600376";
  const id = orderId(FRIDAY, origin, 1);
  const records = [
    rec("open", "open", "09:00:00", { capitalCents: 10_000_000, by: "system", opId: null }),
    rec("order", id, "10:00:00", {
      side: "buy", symbol: "sh600376", name: "首开股份", priceCents: 372, qty: 1_000, venue: "continuous", releaseAt: null, until: null,
      checkAt: null, reprice: false, how: "打板", by: "plan", origin, plan: null, params: null, quotedMs: 0, look: null,
    }),
    rec("fill", `${id}:f1`, "10:01:00", {
      orderId: id, priceCents: 372, qty: 1_000, feesCents: { commission: 500, transfer: 4, stamp: 0 }, how: "吃卖盘", quotedMs: 0, look: null,
    }),
  ];
  const fold = foldAccount(records);
  const valueCents = 372 * 1_000;
  const equityCents = fold.cashCents + valueCents;
  records.push(rec("settle", `${FRIDAY}:settle`, "15:05:00", {
    closesCents: { sh600376: 372 }, cashCents: fold.cashCents, valueCents, equityCents, peakCents: Math.max(fold.peakCents, equityCents), owed: [], notes: [],
  }));
  return records;
}

// A real account and plans' ledger in a temporary directory, the executor on
// the account's hooks, and the plan's first version adopted at 09:00.
function setup(t, { plan = cleanPlan(), seed = [], stage = "修复" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plan-executor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dir, fs });
  for (const record of seed) store.appendLine(ACCOUNT_FILE, record);
  let clock = instant("09:00:00");
  const s = { stage, store };
  const planBook = createPlanBook({ store, now: () => clock });
  planBook.start();
  let account = null;
  const logs = [];
  const executor = createPlanExecutor({ book: planBook, account: () => account, now: () => clock, log: (m) => logs.push(m) });
  account = createPaperAccount({
    store, now: () => clock, stageNow: () => s.stage,
    triggers: executor.triggers, planCancel: executor.planCancel, entryHolds: executor.entryHolds,
  });
  account.start();
  const version = versionRecord(plan);
  planBook.append(version);
  executor.adopt(version);
  let seen = store.readLines(ACCOUNT_FILE).records.length;
  return Object.assign(s, {
    account, executor, planBook, logs,
    look(at, books) {
      clock = instant(at);
      account.onLook(look(at, books));
    },
    // The account's records appended since the last call.
    fresh() {
      const all = store.readLines(ACCOUNT_FILE).records;
      const out = all.slice(seen);
      seen = all.length;
      return out;
    },
    fold: () => foldAccount(store.readLines(ACCOUNT_FILE).records),
    entry: (entryId = "v1-b1") => executor.state(TODAY).entries.find((e) => e.entryId === entryId),
  });
}

const ordersIn = (records) => records.filter((r) => r.kind === "order" && r.side === "buy");
const cancelsIn = (records) => records.filter((r) => r.kind === "cancel");

test("打板 fires on the first look where ask1 is at the limit: 8,800 shares at 3.38", (t) => {
  const s = setup(t);
  assert.equal(s.entry().state, "waiting");
  s.look("09:45:00", [kaisa("09:45:00")]);
  assert.deepEqual(ordersIn(s.fresh()), [], "an ordinary look");
  s.look("10:00:00", [atLimit("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  assert.equal(order.id, "2026-12-21:buy.p-20261221.v1-b1:1");
  assert.equal(order.qty, 8_800);
  assert.equal(order.priceCents, 338);
  assert.equal(order.until, "14:50:00");
  assert.equal(order.how, "打板");
  const entry = s.entry();
  assert.equal(entry.state, "placed");
  assert.deepEqual(entry.orderIds, [order.id]);
  const waiting = s.fold().waitingRules.get(ORIGIN);
  assert.equal(waiting.symbol, "sz000796");
  assert.deepEqual(waiting.list, EXITS);
  assert.deepEqual(waiting.from, { planId: "p-20261221", version: 1 });
  // The next look does not hand it in again.
  s.look("10:00:03", [atLimit("10:00:03")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
});

test("打板 does not fire before its window or on an ordinary look", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ params: { windowStart: "10:00" } })] }) });
  s.look("09:45:00", [atLimit("09:45:00")]);
  s.look("10:00:00", [kaisa("10:00:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.equal(s.entry().state, "waiting");
  s.look("10:00:03", [atLimit("10:00:03")]);
  assert.equal(ordersIn(s.fresh()).length, 1);
});

test("打板 with first seal only is void once the stock broke today, and when a break cannot be known", (t) => {
  const plan = cleanPlan({ buys: [cleanBuy({ params: { windowStart: "10:00" } })] });
  // Sealed at 09:45, broken at 09:50: at the limit again at 10:00 it is not the first seal.
  const broke = setup(t, { plan });
  broke.look("09:45:00", [sealed("09:45:00")]);
  broke.look("09:50:00", [kaisa("09:50:00", { last: 330, high: 338 })]);
  broke.look("10:00:00", [atLimit("10:00:00", { high: 338 })]);
  assert.deepEqual(ordersIn(broke.fresh()), []);
  assert.deepEqual([broke.entry().state, broke.entry().why], ["void", "今天炸过板"]);

  // First seen sealed at 09:45 (after the open, no pool count): whether it broke before cannot be told.
  const unknown = setup(t, { plan });
  unknown.look("09:45:00", [sealed("09:45:00")]);
  unknown.look("10:00:00", [sealed("10:00:00")]);
  assert.deepEqual(ordersIn(unknown.fresh()), []);
  assert.deepEqual([unknown.entry().state, unknown.entry().why], ["void", "看不清今天炸没炸过，按炸过算"]);
});

test("排板 goes in at the first look from 09:15:00 at 3.38, venue auction", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ method: "排板" })] }) });
  s.look("09:14:57", [kaisa("09:14:57", { open: 0, volume: 0 })]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  s.look("09:15:00", [auction("09:15:00", 330)]);
  const [order] = ordersIn(s.fresh());
  assert.equal(order.priceCents, 338);
  assert.equal(order.venue, "auction");
  assert.equal(order.checkAt, "09:19:45");
  assert.equal(s.entry().state, "placed");
});

test("a 排板 first possible at 09:19:46 is void (服务没在 09:19:45 前起来)", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ method: "排板" })] }) });
  s.look("09:19:46", [auction("09:19:46", 330)]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "服务没在 09:19:45 前起来"]);
});

test("竞价买 from 09:20:00: the first look whose auction change is in its range places 3.16", (t) => {
  const plan = cleanPlan({ buys: [cleanBuy({ method: "竞价买", params: { min: -2, max: 5 } })] });
  const s = setup(t, { plan });
  s.look("09:19:57", [auction("09:19:57", 310)]);
  assert.deepEqual(ordersIn(s.fresh()), [], "before 09:20 the auction price is not read");
  s.look("09:20:00", [auction("09:20:00", 330)]);
  assert.deepEqual(ordersIn(s.fresh()), [], "+7.49 % is over 5");
  s.look("09:20:03", [auction("09:20:03", 310)]);
  const [order] = ordersIn(s.fresh());
  assert.equal(order.priceCents, 316, "floor(310 × 1.02)");
  assert.equal(order.venue, "auction");

  // One whose range is never met is void from 09:24:51.
  const never = setup(t, { plan });
  never.look("09:20:00", [auction("09:20:00", 330)]);
  never.look("09:24:50", [auction("09:24:50", 330)]);
  assert.equal(never.entry().state, "waiting");
  never.look("09:24:51", [auction("09:24:51", 310)]);
  assert.deepEqual(ordersIn(never.fresh()), []);
  assert.deepEqual([never.entry().state, never.entry().why], ["void", "竞价条件没成立"]);
});

test("低吸 rests from its window's start: 3 % under the close is 2.98", (t) => {
  const plan = cleanPlan({ buys: [cleanBuy({ method: "低吸", params: { prevPct: -3, windowStart: "10:00", windowEnd: "14:00" } })] });
  const s = setup(t, { plan });
  s.look("09:45:00", [kaisa("09:45:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  s.look("10:00:00", [kaisa("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  assert.equal(order.priceCents, 298);
  assert.equal(order.venue, "continuous");
  assert.equal(order.until, "14:00:00");
});

test("the mode changes at 10:00 to 退潮: the entry pauses and its resting order is cancelled; back to 修复 at 11:30 it waits again", (t) => {
  const plan = cleanPlan({ buys: [cleanBuy({ method: "低吸", params: { prevPct: -3, windowStart: "09:30", windowEnd: "14:00" } })] });
  const s = setup(t, { plan });
  s.look("09:31:00", [kaisa("09:31:00")]);
  const [first] = ordersIn(s.fresh());
  assert.ok(first);
  s.stage = "退潮";
  s.look("10:00:00", [kaisa("10:00:00")]);
  assert.deepEqual([s.entry().state, s.entry().why], ["paused", "这条暂停（现在是退潮）"]);
  const records = s.fresh();
  assert.deepEqual(cancelsIn(records).map((r) => [r.orderId, r.why]), [[first.id, "这条暂停（现在是退潮）"]]);
  assert.deepEqual(ordersIn(records), []);
  s.look("10:00:03", [kaisa("10:00:03")]);
  assert.deepEqual(ordersIn(s.fresh()), [], "paused: nothing handed in");
  s.stage = "修复";
  s.look("11:30:00", [kaisa("11:30:00")]);
  assert.deepEqual([s.entry().state, s.entry().why], ["waiting", null]);
  s.look("13:00:00", [kaisa("13:00:00")]);
  const [second] = ordersIn(s.fresh());
  assert.equal(second.id, "2026-12-21:buy.p-20261221.v1-b1:2");
});

test("a condition that cannot be told holds nothing back and voids nothing; the entry waits", (t) => {
  const onShoukai = [{ kind: "sealedNow", symbol: "sh600376" }];
  const held = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ require: onShoukai })] }) });
  held.look("10:00:00", [atLimit("10:00:00")]);
  assert.deepEqual(ordersIn(held.fresh()), [], "首开 has no quote in this look: 还要满足 is not met");
  assert.equal(held.entry().state, "waiting");

  const voiding = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ voidIf: onShoukai })] }) });
  voiding.look("10:00:00", [atLimit("10:00:00")]);
  assert.equal(ordersIn(voiding.fresh()).length, 1, "作废 cannot be told: not void");
  assert.equal(voiding.entry().state, "placed");
});

test("require failing cancels the resting order and the entry may go again, three times at most", (t) => {
  const plan = cleanPlan({
    buys: [cleanBuy({
      method: "低吸", params: { prevPct: -3, windowStart: "09:30", windowEnd: "14:00" }, require: [{ kind: "changeNow", symbol: "sh600376", min: 0 }],
    })],
  });
  const s = setup(t, { plan });
  const up = (at) => [kaisa(at), shoukai(at, { last: 380 })];
  const down = (at) => [kaisa(at), shoukai(at, { last: 365, bids: [[364, 10_000]], asks: [[365, 10_000]] })];
  const placed = [];
  const cancelled = [];
  const times = ["10:00:00", "10:00:03", "10:00:06", "10:00:09", "10:00:12", "10:00:15"];
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const [on, off] = times.slice(2 * i, 2 * i + 2);
    s.look(on, up(on));
    placed.push(...ordersIn(s.fresh()));
    s.look(off, down(off));
    cancelled.push(...cancelsIn(s.fresh()).map((r) => r.why));
  }
  assert.deepEqual(placed.map((o) => o.id), [1, 2, 3].map((k) => `2026-12-21:${ORIGIN}:${k}`));
  assert.deepEqual(cancelled, Array(3).fill("还要满足的条件不再成立"));
  s.look("10:00:18", up("10:00:18"));
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "下了 3 次都撤了"]);
  assert.equal(s.entry().orderIds.length, 3);
  // Between two tries the entry went back to waiting, saying why.
  const states = s.store.readLines("paper-plans.jsonl").records.filter((r) => r.kind === "entry").map((r) => [r.state, r.why]);
  assert.deepEqual(states, [
    ["waiting", null], ["placed", null], ["waiting", "还要满足的条件不再成立"], ["placed", null],
    ["waiting", "还要满足的条件不再成立"], ["placed", null], ["void", "下了 3 次都撤了"],
  ]);
});

test("the plan's symbols put the entries' own stocks before the stocks their conditions watch", (t) => {
  const plan = cleanPlan({
    buys: [cleanBuy({ require: [{ kind: "sealedNow", symbol: "sh600376" }] })],
    holds: [{ symbol: "sh600048", exits: "照旧" }],
  });
  const s = setup(t, { plan });
  assert.deepEqual(s.executor.triggers.symbols(), ["sz000796", "sh600376", "sh600048"]);
  assert.deepEqual(s.account.symbols().filter((x) => x.why === "plan").map((x) => x.symbol), ["sz000796", "sh600376", "sh600048"]);
});

test("nothing new after 14:57: the entries left are done (到收盘条件没到)", (t) => {
  const s = setup(t);
  s.look("14:56:57", [kaisa("14:56:57")]);
  assert.equal(s.entry().state, "waiting");
  s.look("14:57:00", [atLimit("14:57:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["done", "到收盘条件没到"]);
  assert.deepEqual(s.executor.triggers.symbols(), [], "done entries are not watched");
});

test("空仓: no buy is handed in, holds still register", (t) => {
  const exits = [{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  const s = setup(t, { plan: cleanPlan({ buys: [], holds: [{ symbol: "sh600376", exits }] }), seed: fridayHolding() });
  const rules = s.fold().positions.get("sh600376").rules;
  assert.deepEqual(rules.list, exits);
  assert.deepEqual(rules.from, { planId: "p-20261221", version: 1 });
  s.look("10:00:00", [kaisa("10:00:00"), shoukai("10:00:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual(s.executor.state(TODAY).entries.map((e) => [e.entryId, e.kind]), [["v1-h1", "hold"]]);
});

test("作废 that holds voids the entry, and its resting order is cancelled saying why", (t) => {
  const plan = cleanPlan({
    buys: [cleanBuy({
      method: "低吸", params: { prevPct: -3, windowStart: "09:30", windowEnd: "14:00" }, voidIf: [{ kind: "changeNow", symbol: "sh600376", max: -3 }],
    })],
  });
  const s = setup(t, { plan });
  s.look("10:00:00", [kaisa("10:00:00"), shoukai("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  assert.ok(order);
  s.look("10:00:03", [kaisa("10:00:03"), shoukai("10:00:03", { last: 355, bids: [[354, 10_000]], asks: [[355, 10_000]] })]);
  const why = "作废条件成立：首开股份 涨幅不到 -3%";
  assert.deepEqual([s.entry().state, s.entry().why], ["void", why]);
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => [r.orderId, r.why]), [[order.id, `这条作废了：${why}`]]);
});

// ---- Fix round 1: what the review asked to pin down ----

const dip = (fields = {}) => cleanBuy({ method: "低吸", params: { prevPct: -3, windowStart: "09:30", windowEnd: "14:00" }, ...fields });
// 凯撒 traded down to 2.98 with 10,000 offered there: a 低吸 at 2.98 takes part of it.
const dipped = (at) => kaisa(at, { last: 298, low: 298, bids: [[297, 10_000]], asks: [[298, 10_000]] });

test("a partly filled buy keeps its fill; the rest goes when the mode changes, and the entry pauses", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip()] }) });
  s.look("10:00:00", [kaisa("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  s.look("10:00:03", [dipped("10:00:03")]);
  const fills = s.fresh().filter((r) => r.kind === "fill");
  assert.ok(fills.length > 0 && fills.reduce((n, f) => n + f.qty, 0) < order.qty, "partly filled");
  assert.equal(s.entry().state, "placed", "a fill keeps the entry placed");
  s.stage = "退潮";
  s.look("10:00:06", [kaisa("10:00:06")]);
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => [r.orderId, r.why]), [[order.id, "这条暂停（现在是退潮）"]]);
  assert.equal(s.entry().state, "paused");
  assert.ok(s.fold().positions.has("sz000796"), "the fill is kept");
  s.stage = "修复";
  s.look("10:00:09", [kaisa("10:00:09")]);
  assert.deepEqual(ordersIn(s.fresh()), [], "bought: nothing new is placed");
  assert.equal(s.entry().state, "placed");
});

test("a partly filled buy whose 作废 holds: the rest is cancelled and the entry is void", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip({ voidIf: [{ kind: "changeNow", symbol: "sh600376", max: -3 }] })] }) });
  s.look("10:00:00", [kaisa("10:00:00"), shoukai("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  s.look("10:00:03", [dipped("10:00:03"), shoukai("10:00:03")]);
  assert.ok(s.fresh().some((r) => r.kind === "fill"));
  s.look("10:00:06", [kaisa("10:00:06"), shoukai("10:00:06", { last: 355, bids: [[354, 10_000]], asks: [[355, 10_000]] })]);
  assert.equal(s.entry().state, "void");
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => r.orderId), [order.id]);
  assert.ok(s.fold().positions.has("sz000796"));
});

test("打板 does not fire on a last trade at the limit with ask1 below it", (t) => {
  const s = setup(t);
  s.look("10:00:00", [kaisa("10:00:00", { last: 338, high: 338, bids: [[336, 1_000]], asks: [[337, 50_000]] })]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.equal(s.entry().state, "waiting");
});

test("a look without the watched stock leaves the resting order alone and burns no try", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip({ require: [{ kind: "changeNow", symbol: "sh600376", min: 0 }] })] }) });
  s.look("10:00:00", [kaisa("10:00:00"), shoukai("10:00:00", { last: 380 })]);
  assert.equal(ordersIn(s.fresh()).length, 1);
  s.look("10:00:03", [kaisa("10:00:03")]);
  s.look("10:00:06", [kaisa("10:00:06")]);
  assert.deepEqual(cancelsIn(s.fresh()), []);
  assert.equal(s.entry().state, "placed");
});

test("pause cancels do not count toward the three tries", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip()] }) });
  const times = ["10:00:00", "10:00:03", "10:00:06", "10:00:09", "10:00:12", "10:00:15"];
  for (let i = 0; i < 3; i += 1) {
    s.stage = "修复";
    s.look(times[2 * i], [kaisa(times[2 * i])]);
    s.stage = "退潮";
    s.look(times[2 * i + 1], [kaisa(times[2 * i + 1])]);
  }
  s.stage = "修复";
  s.look("10:00:18", [kaisa("10:00:18")]);
  assert.deepEqual(ordersIn(s.fresh()).map((o) => o.id.split(":").pop()), ["1", "2", "3", "4"]);
  assert.equal(s.entry().state, "placed");
});

test("the owner's cancel of a plan's buy ends the entry: done, not placed again", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip()] }) });
  s.look("10:00:00", [kaisa("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  s.account.cancelOrder(order.id, { opId: "own-1" });
  s.look("10:00:03", [kaisa("10:00:03")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["done", "所有者撤了这张单"]);
});

test("打板 with minSealWan: a seal too thin waits, a thick one fires", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ params: { minSealWan: 5000 } })] }) });
  s.look("09:45:00", [kaisa("09:45:00")]);
  s.look("09:50:00", [kaisa("09:50:00", { last: 338, high: 338, bids: [[338, 1_000_000]], asks: [] })]);
  assert.deepEqual(ordersIn(s.fresh()), [], "338 万 is under 5,000 万");
  s.look("09:50:03", [kaisa("09:50:03", { last: 338, high: 338, bids: [[338, 20_000_000]], asks: [] })]);
  assert.equal(ordersIn(s.fresh()).length, 1, "6,760 万");
});

test("no 打板 at or after its window's end", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ params: { windowEnd: "10:30" } })] }) });
  s.look("10:30:00", [atLimit("10:30:00")]);
  s.look("10:45:00", [atLimit("10:45:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.equal(s.entry().state, "waiting");
});

test("an order the window took out ends the entry: done (下的单没成交，时间过了)", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip({ params: { prevPct: -3, windowStart: "10:00", windowEnd: "10:30" } })] }) });
  s.look("10:00:00", [kaisa("10:00:00")]);
  assert.equal(ordersIn(s.fresh()).length, 1);
  s.look("10:30:00", [kaisa("10:30:00")]);
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => r.why), ["时间窗到了"]);
  s.look("10:30:03", [kaisa("10:30:03")]);
  assert.deepEqual([s.entry().state, s.entry().why], ["done", "下的单没成交，时间过了"]);
});

test("placed: a gate-4 refusal pauses the entry, another refusal leaves it waiting with the gate's why", (t) => {
  const plan = cleanPlan();
  const s = setup(t, { plan });
  const intent = toIntent(plan, plan.buys[0], { date: TODAY, version: 1, entryId: "v1-b1" });
  s.executor.triggers.placed(intent, { notPlaced: { gate: 4, why: "现在是\"退潮\"，不在这条写的模式里", pause: true } });
  assert.deepEqual([s.entry().state, s.entry().why], ["paused", "现在是\"退潮\"，不在这条写的模式里"]);
  s.executor.triggers.placed(intent, { notPlaced: { gate: 8, why: "现金不够买 100 股" } });
  assert.deepEqual([s.entry().state, s.entry().why], ["waiting", "现金不够买 100 股"]);
});

test("a 排板 the service saw no chance for before 09:19:45 is void (09:19:45 前没下成)", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ method: "排板" })] }) });
  s.look("09:15:00", [shoukai("09:15:00", { open: 0, volume: 0 })]);
  s.look("09:19:45", [auction("09:19:45", 330)]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "09:19:45 前没下成"]);
});

test("竞价买 with minAmountWan waits for the auction amount", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ method: "竞价买", params: { min: -2, max: 5, minAmountWan: 3000 } })] }) });
  s.look("09:20:00", [auction("09:20:00", 310)]);
  assert.deepEqual(ordersIn(s.fresh()), [], "31 万 is under 3,000 万");
  s.look("09:20:03", [auction("09:20:03", 310, 10_000_000)]);
  assert.equal(ordersIn(s.fresh()).length, 1, "3,100 万");
});

test("no trigger on a book that is not fresh in this look", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ params: { windowStart: "10:01" } })] }) });
  const old = atLimit("10:00:00");
  s.look("10:00:00", [old]);
  s.look("10:01:00", [old]);
  assert.deepEqual(ordersIn(s.fresh()), [], "the same quote again is not fresh");
  s.look("10:01:03", [atLimit("10:01:03")]);
  assert.equal(ordersIn(s.fresh()).length, 1);
});

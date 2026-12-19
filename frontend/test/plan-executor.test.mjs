import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { ACCOUNT_FILE, foldAccount, orderId } from "../paper-ledger.mjs";
import { createPaperAccount } from "../paper-account.mjs";
import { createPlanBook, foldPlans } from "../plan-ledger.mjs";
import { MAX_TRIES, createPlanExecutor, effectiveBeforeOpen } from "../plan-executor.mjs";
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
// `restart()` opens a new ledger, executor and account on the same directory.
function setup(t, { plan = cleanPlan(), seed = [], stage = "修复", pool = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plan-executor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dir, fs });
  for (const record of seed) store.appendLine(ACCOUNT_FILE, record);
  let clock = instant("09:00:00");
  const s = { stage, store };
  function open() {
    const planBook = createPlanBook({ store, now: () => clock });
    planBook.start();
    let account = null;
    const logs = [];
    const executor = createPlanExecutor({ book: planBook, account: () => account, now: () => clock, log: (m) => logs.push(m) });
    account = createPaperAccount({
      store, now: () => clock, stageNow: () => s.stage, pool,
      triggers: executor.triggers, planCancel: executor.planCancel, entryHolds: executor.entryHolds,
    });
    account.start();
    Object.assign(s, { account, executor, planBook, logs });
  }
  open();
  const version = versionRecord(plan);
  s.planBook.append(version);
  s.executor.adopt(version);
  let seen = store.readLines(ACCOUNT_FILE).records.length;
  return Object.assign(s, {
    look(at, books) {
      clock = instant(at);
      s.account.onLook(look(at, books));
    },
    // A look that failed (fetched: the watch asked and got nothing), or with nothing to ask (fetched: false).
    bad(at, { fetched = true } = {}) {
      clock = instant(at);
      s.account.onLook({ at: instant(at), fetched: fetched ? instant(at) : false, ok: false, stale: false, books: new Map() });
    },
    // The clock moved with no look.
    at(at) {
      clock = instant(at);
    },
    restart(at) {
      clock = instant(at);
      open();
    },
    // A later version recorded at `at` (in force from `effectiveAt`) and handed to adopt.
    version(plan, n, at, effectiveAt = at) {
      clock = instant(at);
      const record = versionRecord(plan, { version: n, at: `${TODAY}T${at}+08:00`, effectiveAt: `${TODAY}T${effectiveAt}+08:00`, round: "auction" });
      s.planBook.append(record);
      return s.executor.adopt(record);
    },
    // The account's records appended since the last call.
    fresh() {
      const all = store.readLines(ACCOUNT_FILE).records;
      const out = all.slice(seen);
      seen = all.length;
      return out;
    },
    fold: () => foldAccount(store.readLines(ACCOUNT_FILE).records),
    plans: () => store.readLines("paper-plans.jsonl").records,
    entry: (entryId = "v1-b1") => s.executor.state(TODAY).entries.find((e) => e.entryId === entryId),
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

// ---- Task 8: 09:19:45, the auction review, a new version taking over, the owner's void, a restart ----

const shoukaiId = (n = 1, entryId = "v1-b2") => `${TODAY}:buy.p-20261221.${entryId}:${n}`;
const kaisaId = (n = 1, entryId = "v1-b1") => `${TODAY}:buy.p-20261221.${entryId}:${n}`;
// 凯撒 in the opening auction at the limit, 110,200 matched and 27,527,000 bid
// unmatched: the 9,304 万 seal of the 12-18 record's 145719.
const kaisaSealed = (at) => kaisa(at, { last: 307, open: 0, volume: 0, bids: [[338, 110_200], [0, 27_527_000]], asks: [[338, 110_200]] });
// 首开 (previous close 3.72, limit up 4.09) in the opening auction at `price`.
const shoukaiAuction = (at, price) =>
  shoukai(at, { last: 372, open: 0, volume: 0, bids: [[price, 100_000], [0, 50_000]], asks: [[price, 100_000]] });
// The 09:25 open: 凯撒 at `open`, 500,000 traded in the auction.
const kaisaOpen = (at, open, fields = {}) =>
  kaisa(at, { last: open, open, volume: 500_000, bids: [[open - 1, 10_000]], asks: [[open, 10_000]], ...fields });
const board = (fields = {}) => cleanBuy({ method: "排板", ...fields });
const openBuy = (fields = {}) => cleanBuy({ method: "开盘买", params: { max: 8 }, ...fields });

test("at 09:19:45 the 排板 stays only when its conditions hold", (t) => {
  const kept = setup(t, { plan: cleanPlan({ buys: [board({ require: [{ kind: "auctionSeal", minWan: 8000 }] })] }) });
  kept.look("09:15:00", [kaisaSealed("09:15:00")]);
  const [order] = ordersIn(kept.fresh());
  kept.look("09:19:45", [kaisaSealed("09:19:45")]);
  assert.deepEqual(cancelsIn(kept.fresh()), [], "9,304 万 is over 8,000 万");
  assert.equal(kept.entry().state, "placed");
  assert.ok(order);

  const voided = setup(t, { plan: cleanPlan({ buys: [board({ voidIf: [{ kind: "oneWord", symbol: "sh600376", is: true }] })] }) });
  voided.look("09:15:00", [kaisaSealed("09:15:00"), shoukaiAuction("09:15:00", 380)]);
  const [second] = ordersIn(voided.fresh());
  voided.look("09:19:45", [kaisaSealed("09:19:45"), shoukaiAuction("09:19:45", 409)]);
  assert.deepEqual(cancelsIn(voided.fresh()).map((r) => [r.orderId, r.why]), [[second.id, "这一条的条件不再成立"]]);
  assert.deepEqual([voided.entry().state, voided.entry().why], ["void", "09:19:45 作废条件成立：首开股份 一字开"]);
});

test("at 09:19:45 a condition on a stock with no quote cancels the 排板", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [board({ voidIf: [{ kind: "oneWord", symbol: "sh600376", is: true }] })] }) });
  s.look("09:15:00", [kaisaSealed("09:15:00")]);
  const [order] = ordersIn(s.fresh());
  s.look("09:19:45", [kaisaSealed("09:19:45")]);
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => [r.orderId, r.why]), [[order.id, "这一条的条件不再成立"]]);
  assert.equal(s.entry().state, "void");
  assert.equal(s.entry().why, "09:19:45 看不清：sh600376 一字开，按撤算", "no quote: no name either");
});

test("the 09:25:30 review: 开盘买 with the open at +7.49 % inside max 8 goes held at 3.33; outside it is void", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [openBuy()] }) });
  assert.equal(s.entry().state, "waitingAuction");
  s.look("09:25:03", [kaisaOpen("09:25:03", 330)]);
  assert.deepEqual(ordersIn(s.fresh()), [], "the review is from 09:25:30");
  assert.equal(s.executor.state(TODAY).reviewed, false);
  s.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  const [order] = ordersIn(s.fresh());
  assert.equal(order.priceCents, 333);
  assert.equal(order.venue, "held");
  assert.equal(order.releaseAt, "09:30:00");
  assert.equal(s.entry().state, "placed");
  const state = s.executor.state(TODAY);
  assert.equal(state.reviewed, true);
  assert.deepEqual(state.reviews, [{ entryId: "v1-b1", holds: true, why: null }]);

  const outside = setup(t, { plan: cleanPlan({ buys: [openBuy({ params: { max: 5 } })] }) });
  outside.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  assert.deepEqual(ordersIn(outside.fresh()), []);
  assert.deepEqual([outside.entry().state, outside.entry().why], ["void", "开盘涨幅不在区间里"]);
});

test("the 09:25:30 review voids what it cannot tell", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ require: [{ kind: "oneWord", symbol: "sh600376", is: false }] })] }) });
  s.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  const { reviews, reviewed } = s.executor.state(TODAY);
  assert.equal(reviewed, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].holds, false);
  assert.equal(s.entry().state, "void");
  assert.equal(s.entry().why, "看不清：sh600376 不是一字开，按作废算");
});

test("the day counts as reviewed at 09:25:30 with nothing to review", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [], holds: [{ symbol: "sh600048", exits: "照旧" }] }) });
  s.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  assert.equal(s.executor.state(TODAY).reviewed, true);
  assert.deepEqual(s.plans().filter((r) => r.kind === "review").map((r) => [r.id, r.entryId]), [[`${TODAY}:review`, null]]);
});

test("up first at 09:31: 开盘买 is void, 打板 is reviewed from the open", (t) => {
  const plan = cleanPlan({
    buys: [
      openBuy(),
      cleanBuy({ id: "b2", symbol: "sh600376", name: "首开股份", require: [{ kind: "openChange", min: 0 }] }),
      // The auction's amount cannot be read from a book after 09:30 (its volume is the day's).
      cleanBuy({ id: "b3", method: "低吸", params: { prevPct: -3, windowStart: "09:30", windowEnd: "14:00" }, require: [{ kind: "auctionAmount", minWan: 1 }] }),
    ],
  });
  const s = setup(t, { plan });
  s.look("09:31:00", [kaisaOpen("09:31:00", 330), shoukai("09:31:00", { open: 375 })]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "服务 09:30 以后才起来"]);
  assert.equal(s.entry("v1-b2").state, "waiting");
  assert.equal(s.entry("v1-b3").state, "void");
  assert.match(s.entry("v1-b3").why, /^看不清：/);
  const { reviews, reviewed } = s.executor.state(TODAY);
  assert.deepEqual(reviews.map((r) => [r.entryId, r.holds]), [["v1-b1", false], ["v1-b2", true], ["v1-b3", false]]);
  assert.equal(reviewed, false, "no look in 09:25:30–09:29:59");
  // The reviewed 打板 then fires on the board.
  s.look("09:40:00", [kaisaOpen("09:40:00", 330), shoukai("09:40:00", { open: 375, last: 405, bids: [[405, 1_000]], asks: [[409, 50_000]] })]);
  assert.deepEqual(ordersIn(s.fresh()).map((o) => o.id), [shoukaiId(1)]);
});

test("the auction version keeps a held 开盘买 at the same price and recalls one at another", (t) => {
  const same = setup(t, { plan: cleanPlan({ buys: [openBuy()] }) });
  same.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  const [order] = ordersIn(same.fresh());
  assert.equal(order.priceCents, 333);
  const kept = same.version(cleanPlan({ buys: [openBuy({ params: { max: 8, chasePct: 1 } })] }), 2, "09:28:00");
  assert.deepEqual(kept, { kept: [order.id], dropped: [], recalled: [] });
  assert.deepEqual(same.plans().filter((r) => r.kind === "adopt").map((r) => [r.orderId, r.entryId, r.version, r.origin]), [[order.id, "v2-b1", 2, ORIGIN]]);
  assert.deepEqual([same.entry("v2-b1").state, same.entry("v2-b1").orderIds], ["placed", [order.id]]);
  assert.deepEqual(same.fold().waitingRules.get(ORIGIN).from, { planId: "p-20261221", version: 2 }, "its exits are v2's, under its own origin");
  same.look("09:28:10", [kaisaOpen("09:28:10", 330)]);
  assert.deepEqual(ordersIn(same.fresh()), [], "nothing placed twice");

  const other = setup(t, { plan: cleanPlan({ buys: [openBuy()] }) });
  other.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  const [first] = ordersIn(other.fresh());
  const result = other.version(cleanPlan({ buys: [openBuy({ params: { max: 8, chasePct: 2 } })] }), 2, "09:28:00");
  assert.deepEqual(result, { kept: [], dropped: [], recalled: [first.id] });
  assert.deepEqual(cancelsIn(other.fresh()).map((r) => [r.orderId, r.why]), [[first.id, "换了新一版"]]);
  const old = other.planBook.day(TODAY).entries.get("v1-b1");
  assert.deepEqual([old.state, old.why], ["void", "换了新一版"]);
  // The auction version's own 开盘买 is reviewed at the next look and goes out at 09:30:00 (preflight S5).
  assert.equal(other.entry("v2-b1").state, "waitingAuction");
  other.look("09:28:10", [kaisaOpen("09:28:10", 330)]);
  const [next] = ordersIn(other.fresh());
  assert.deepEqual([next.id, next.priceCents, next.venue, next.releaseAt], [kaisaId(1, "v2-b1"), 336, "held", "09:30:00"]);
  other.look("09:30:00", [kaisaOpen("09:30:00", 330, { volume: 600_000 })]);
  const orders = other.fold().orders;
  assert.equal(orders.get(first.id).state, "cancelled", "the recalled one does not go out");
  assert.notEqual(orders.get(next.id).state, "held");
});

test("orders placed in the opening auction stay as they are through the auction version", (t) => {
  const plan = cleanPlan({
    buys: [board(), cleanBuy({ id: "b2", symbol: "sh600376", name: "首开股份", method: "竞价买", params: { min: -2, max: 5 } })],
  });
  const s = setup(t, { plan });
  s.look("09:15:00", [kaisaSealed("09:15:00")]);
  s.look("09:19:45", [kaisaSealed("09:19:45")]);
  s.look("09:21:00", [kaisaSealed("09:21:00"), shoukaiAuction("09:21:00", 375)]);
  assert.deepEqual(ordersIn(s.fresh()).map((o) => o.id), [kaisaId(1), shoukaiId(1)]);
  const result = s.version(cleanPlan({ buys: [] }), 2, "09:28:00");
  assert.deepEqual(result, { kept: [], dropped: [], recalled: [] });
  s.look("09:28:10", [kaisaSealed("09:28:10"), shoukaiAuction("09:28:10", 375)]);
  assert.deepEqual(cancelsIn(s.fresh()), []);
  assert.deepEqual([s.executor.state(TODAY).version, s.planBook.day(TODAY).entries.get("v1-b1").state], [2, "placed"]);
  assert.equal(s.planBook.day(TODAY).entries.get("v1-b2").state, "placed");
  assert.deepEqual([...s.planBook.day(TODAY).owners].map(([id, entryId]) => [id, entryId]), [[kaisaId(1), "v1-b1"], [shoukaiId(1), "v1-b2"]]);
});

test("a 一字 排板 queuing on after 09:30 counts as 打板 at the next version", (t) => {
  const yiZi = (at) => kaisa(at, { last: 338, open: 338, high: 338, low: 338, volume: 110_200, bids: [[338, 27_527_000]], asks: [] });
  const queued = (s) => {
    s.look("09:15:00", [kaisaSealed("09:15:00")]);
    s.look("09:19:45", [kaisaSealed("09:19:45")]);
    s.look("09:25:03", [yiZi("09:25:03")]);
    s.look("09:30:03", [yiZi("09:30:03")]);
    s.fresh();
    return s.account.view().orders.find((o) => o.id === kaisaId(1));
  };
  const s = setup(t, { plan: cleanPlan({ buys: [board()] }) });
  const before = queued(s);
  assert.ok(before.aheadShares > 0, "queuing behind the seal");
  const result = s.version(cleanPlan({ buys: [cleanBuy()] }), 2, "10:00:00");
  assert.deepEqual(result, { kept: [kaisaId(1)], dropped: [], recalled: [] });
  assert.equal(s.account.view().orders.find((o) => o.id === kaisaId(1)).aheadShares, before.aheadShares);
  s.look("10:00:03", [yiZi("10:00:03")]);
  assert.deepEqual(cancelsIn(s.fresh()), []);
  assert.equal(s.entry("v2-b1").state, "placed");

  const d = setup(t, { plan: cleanPlan({ buys: [board()] }) });
  queued(d);
  const dropped = d.version(cleanPlan({ buys: [cleanBuy({ method: "低吸", params: { prevPct: -3, windowStart: "10:00", windowEnd: "14:00" } })] }), 2, "10:00:00");
  assert.deepEqual(dropped, { kept: [], dropped: [kaisaId(1)], recalled: [] });
  d.look("10:00:03", [yiZi("10:00:03")]);
  assert.deepEqual(cancelsIn(d.fresh()).map((r) => [r.orderId, r.why]), [[kaisaId(1), "换了新一版"]]);
});

test("a midday version waits for 13:00:00, and the old one rules until then", (t) => {
  const plan = cleanPlan({
    buys: [cleanBuy(), cleanBuy({ id: "b2", symbol: "sh600376", name: "首开股份", method: "低吸", params: { prevPct: -3, windowStart: "09:30", windowEnd: "14:50" } })],
  });
  const s = setup(t, { plan });
  s.look("10:00:00", [kaisa("10:00:00"), shoukai("10:00:00")]);
  assert.deepEqual(ordersIn(s.fresh()).map((o) => o.id), [shoukaiId(1)]);
  const midday = cleanPlan({ buys: [cleanBuy({ id: "b1", symbol: "sh600048", name: "保利发展" })] });
  assert.deepEqual(s.version(midday, 2, "12:49:59", "13:00:00"), { kept: [], dropped: [], recalled: [] });
  s.look("12:59:57", [kaisa("12:59:57"), shoukai("12:59:57")]);
  assert.equal(s.executor.state(TODAY).version, 1);
  assert.deepEqual([s.entry("v1-b1").state, s.entry("v1-b2").state], ["waiting", "placed"]);
  assert.deepEqual(s.plans().filter((r) => r.entryId?.startsWith("v2") || r.kind === "drop"), [], "nothing of v2 before 13:00");
  s.look("13:00:00", [kaisa("13:00:00"), shoukai("13:00:00")]);
  assert.equal(s.executor.state(TODAY).version, 2);
  const day = s.planBook.day(TODAY);
  assert.deepEqual([day.entries.get("v1-b1").state, day.entries.get("v1-b1").why], ["void", "换了新一版"]);
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => [r.orderId, r.why]), [[shoukaiId(1), "换了新一版"]]);
  assert.equal(s.entry("v2-b1").state, "waiting");
});

test("holds of a new version register their exits; 照旧 and holdings left out keep theirs", (t) => {
  const stop5 = [{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  const s = setup(t, { plan: cleanPlan({ buys: [], holds: [{ symbol: "sh600376", exits: stop5 }] }), seed: fridayHolding() });
  const rules = () => s.fold().positions.get("sh600376").rules;
  assert.deepEqual([rules().list, rules().from], [stop5, { planId: "p-20261221", version: 1 }]);
  s.version(cleanPlan({ buys: [] }), 2, "09:00:10");
  assert.deepEqual([rules().list, rules().from], [stop5, { planId: "p-20261221", version: 1 }], "left out");
  s.version(cleanPlan({ buys: [], holds: [{ symbol: "sh600376", exits: "照旧" }] }), 3, "09:00:20");
  assert.deepEqual([rules().list, rules().from], [stop5, { planId: "p-20261221", version: 1 }], "照旧");
  const tighter = [{ kind: "stop", pct: 3 }, { kind: "days", n: 2 }];
  s.version(cleanPlan({ buys: [], holds: [{ symbol: "sh600376", exits: tighter }] }), 4, "09:00:30");
  assert.deepEqual([rules().list, rules().from], [tighter, { planId: "p-20261221", version: 4 }]);
  // Seen again (a look, a restart) it registers nothing more.
  const count = () => s.store.readLines(ACCOUNT_FILE).records.filter((r) => r.kind === "sellRules").length;
  const n = count();
  s.look("09:31:00", [shoukai("09:31:00")]);
  s.restart("09:31:02");
  s.look("09:31:03", [shoukai("09:31:03")]);
  assert.equal(count(), n);
});

test("the owner voids one buy: its resting order is cancelled as the owner's, and the stock is off for the day", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip()] }) });
  s.look("10:00:00", [kaisa("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  s.at("10:00:01");
  const { record, duplicate } = s.executor.ownerVoid({ opId: "op-1", date: TODAY, entryId: "v1-b1" });
  assert.equal(duplicate, false);
  assert.deepEqual([record.id, record.symbols], ["owner:op-1", ["sz000796"]]);
  const fresh = s.fresh();
  assert.deepEqual(fresh.filter((r) => r.kind === "control").map((r) => [r.opId, r.orderId]), [[`op-1:${order.id}`, order.id]]);
  assert.deepEqual(cancelsIn(fresh).map((r) => [r.orderId, r.by]), [[order.id, "owner"]]);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "所有者作废"]);
  assert.ok(foldPlans(s.plans()).get(TODAY).voidedSymbols.has("sz000796"));
  // A retry is the same void; the same opId for another is refused.
  assert.equal(s.executor.ownerVoid({ opId: "op-1", date: TODAY, entryId: "v1-b1" }).duplicate, true);
  assert.throws(() => s.executor.ownerVoid({ opId: "op-1", date: TODAY, entryId: null }), (e) => e.httpStatus === 409);
  assert.throws(() => s.executor.ownerVoid({ opId: "x".repeat(41), date: TODAY, entryId: "v1-b1" }), (e) => e.httpStatus === 422);
  s.look("10:00:03", [kaisa("10:00:03")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
});

test("the owner voids the whole version: every buy is void, holds stay, a later version may buy other stocks; a voided one is refused", (t) => {
  const plan = cleanPlan({
    buys: [cleanBuy(), cleanBuy({ id: "b2", symbol: "sh600376", name: "首开股份" })],
    holds: [{ symbol: "sh600048", exits: "照旧" }],
  });
  const s = setup(t, { plan });
  s.at("09:10:00");
  const { record } = s.executor.ownerVoid({ opId: "op-2", date: TODAY, entryId: null });
  assert.deepEqual([record.version, record.symbols], [1, ["sz000796", "sh600376"]]);
  const states = () => s.executor.state(TODAY).entries.map((e) => [e.entryId, e.state]);
  assert.deepEqual(states(), [["v1-b1", "void"], ["v1-b2", "void"], ["v1-h1", null]]);
  s.version(cleanPlan({ buys: [cleanBuy(), cleanBuy({ id: "b2", symbol: "sz000002", name: "万科A" })] }), 2, "09:12:00");
  assert.deepEqual([s.entry("v2-b1").state, s.entry("v2-b1").why], ["void", "所有者今天作废过这只"]);
  assert.equal(s.entry("v2-b2").state, "waiting");
  const vanke = (at) => book({ symbol: "sz000002", name: "万科A", at, prev: 650, last: 712, bids: [[712, 1_000]], asks: [[715, 50_000]] });
  s.look("10:00:00", [atLimit("10:00:00"), vanke("10:00:00")]);
  assert.deepEqual(ordersIn(s.fresh()).map((o) => o.symbol), ["sz000002"]);
});

test("a hold cannot be voided", (t) => {
  const s = setup(t, { plan: cleanPlan({ holds: [{ symbol: "sh600376", exits: "照旧" }] }) });
  assert.throws(
    () => s.executor.ownerVoid({ opId: "op-3", date: TODAY, entryId: "v1-h1" }),
    (e) => e.httpStatus === 422 && e.message === "持的卖法不能作废：要卖就点'卖掉'",
  );
  assert.deepEqual(s.plans().filter((r) => r.kind === "ownerVoid"), []);
});

test("after a restart the entries, the adopted orders and the drops come back from the ledgers, and nothing is placed twice", (t) => {
  const kaisaDip = dip();
  const plan = cleanPlan({ buys: [kaisaDip, dip({ id: "b2", symbol: "sh600376", name: "首开股份" })] });
  const s = setup(t, { plan });
  s.look("10:00:00", [kaisa("10:00:00"), shoukai("10:00:00")]);
  assert.deepEqual(ordersIn(s.fresh()).map((o) => o.id), [kaisaId(1), shoukaiId(1)]);
  const result = s.version(cleanPlan({ buys: [kaisaDip] }), 2, "10:19:00");
  assert.deepEqual(result, { kept: [kaisaId(1)], dropped: [shoukaiId(1)], recalled: [] });
  const records = s.plans().length;
  s.restart("10:20:00");
  s.look("10:20:00", [kaisa("10:20:00"), shoukai("10:20:00")]);
  const fresh = s.fresh();
  assert.deepEqual(ordersIn(fresh), [], "nothing placed twice");
  assert.deepEqual(cancelsIn(fresh).map((r) => [r.orderId, r.why]), [[shoukaiId(1), "换了新一版"]]);
  assert.deepEqual([s.entry("v2-b1").state, s.entry("v2-b1").orderIds], ["placed", [kaisaId(1)]]);
  assert.deepEqual(s.plans().slice(records), [], "no record written again");
  s.look("10:20:03", [kaisa("10:20:03"), shoukai("10:20:03")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
});

// ---- Task 8 fix round 1 ----

const yiZiOpen = (at) => kaisa(at, { last: 338, open: 338, high: 338, low: 338, volume: 110_200, bids: [[338, 27_527_000]], asks: [] });

test("from 09:30 a 一字 排板 left by the auction version counts as 打板: dropped without the stock, adopted with it", (t) => {
  const throughAuction = (s, plan2) => {
    s.look("09:15:00", [kaisaSealed("09:15:00")]);
    s.look("09:19:45", [kaisaSealed("09:19:45")]);
    s.look("09:25:03", [yiZiOpen("09:25:03")]);
    assert.deepEqual(s.version(plan2, 2, "09:27:00"), { kept: [], dropped: [], recalled: [] }, "before 09:30 it stays");
    s.look("09:27:10", [yiZiOpen("09:27:10")]);
    s.fresh();
  };
  const without = setup(t, { plan: cleanPlan({ buys: [board()] }) });
  throughAuction(without, cleanPlan({ buys: [] }));
  without.look("09:30:03", [yiZiOpen("09:30:03")]);
  assert.deepEqual(cancelsIn(without.fresh()).map((r) => [r.orderId, r.why]), [[kaisaId(1), "换了新一版"]]);
  const ended = without.planBook.day(TODAY).entries.get("v1-b1");
  assert.deepEqual([ended.state, ended.why], ["void", "换了新一版"]);

  const withIt = setup(t, { plan: cleanPlan({ buys: [board()] }) });
  throughAuction(withIt, cleanPlan({ buys: [cleanBuy()] }));
  assert.equal(withIt.entry("v2-b1").state, "waiting");
  withIt.look("09:30:03", [yiZiOpen("09:30:03")]);
  const fresh = withIt.fresh();
  assert.deepEqual([cancelsIn(fresh), ordersIn(fresh)], [[], []]);
  assert.deepEqual(withIt.plans().filter((r) => r.kind === "adopt").map((r) => [r.orderId, r.entryId, r.origin]), [[kaisaId(1), "v2-b1", ORIGIN]]);
  assert.deepEqual([withIt.entry("v2-b1").state, withIt.entry("v2-b1").orderIds], ["placed", [kaisaId(1)]]);
  assert.deepEqual(withIt.fold().waitingRules.get(ORIGIN).from, { planId: "p-20261221", version: 2 });
  // Again after a restart: nothing new.
  const n = withIt.plans().length;
  withIt.restart("09:40:00");
  withIt.look("09:40:00", [yiZiOpen("09:40:00")]);
  assert.equal(withIt.plans().length, n);
  assert.deepEqual(cancelsIn(withIt.fresh()), []);
});

test("an auction order filled at the open stays with its entry, and a restart writes nothing for it", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [board()] }) });
  s.look("09:15:00", [kaisaSealed("09:15:00")]);
  s.look("09:19:45", [kaisaSealed("09:19:45")]);
  s.look("09:25:03", [kaisaOpen("09:25:03", 330)]);
  assert.ok(s.fresh().some((r) => r.kind === "fill"), "bought at the open");
  s.version(cleanPlan({ buys: [] }), 2, "09:27:00");
  s.look("09:30:03", [kaisaOpen("09:30:03", 330)]);
  const n = s.plans().length;
  const entry = s.planBook.day(TODAY).entries.get("v1-b1");
  assert.deepEqual([entry.state, entry.why], ["placed", null], "it bought under its own entry");
  s.restart("09:40:00");
  s.look("09:40:00", [kaisaOpen("09:40:00", 330)]);
  assert.equal(s.plans().length, n, "no 换了新一版 for it");
  assert.equal(s.planBook.day(TODAY).entries.get("v1-b1").state, entry.state);
});

test("the auction version's 开盘买 first seen from 09:30 is void: too late to be reviewed", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [] }) });
  s.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  s.version(cleanPlan({ buys: [openBuy()] }), 2, "09:28:55");
  s.look("09:30:00", [kaisaOpen("09:30:00", 330)]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry("v2-b1").state, s.entry("v2-b1").why], ["void", "这一版 09:30 前没来得及复核"]);
});

test("nothing of the plan's is cancelled 09:20–09:25", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [board()] }) });
  s.look("09:15:00", [kaisaSealed("09:15:00")]);
  s.look("09:19:45", [kaisaSealed("09:19:45")]);
  s.fresh();
  s.stage = "退潮";
  s.look("09:22:00", [kaisaSealed("09:22:00")]);
  s.look("09:24:50", [kaisaSealed("09:24:50")]);
  assert.deepEqual(cancelsIn(s.fresh()), []);
  assert.equal(s.entry().state, "paused");
});

test("the owner's void of a held 开盘买 in 09:25–09:30 takes it back: it does not go out at 09:30", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [openBuy()] }) });
  s.look("09:25:30", [kaisaOpen("09:25:30", 330)]);
  const [order] = ordersIn(s.fresh());
  s.at("09:26:00");
  const first = s.executor.ownerVoid({ opId: "op-9", date: TODAY, entryId: "v1-b1", why: "不想追" });
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => [r.orderId, r.by]), [[order.id, "owner"]]);
  assert.equal(first.record.why, "所有者作废：不想追");
  const again = s.executor.ownerVoid({ opId: "op-9", date: TODAY, entryId: "v1-b1", why: "不想追" });
  assert.deepEqual(again, { record: first.record, duplicate: true }, "a retry gives the same record");
  s.look("09:30:00", [kaisaOpen("09:30:00", 330)]);
  assert.equal(s.fold().orders.get(order.id).state, "cancelled");
  assert.deepEqual(s.fresh().filter((r) => r.kind === "fill"), []);
});

test("an owner's void of a skip numbered 0 is refused", (t) => {
  const s = setup(t, { plan: cleanPlan({ skips: [{ target: "L2", why: "地产线没有接力。" }] }) });
  assert.throws(() => s.executor.ownerVoid({ opId: "op-0", date: TODAY, entryId: "v1-s0" }), (e) => e.httpStatus === 422);
  assert.equal(s.executor.ownerVoid({ opId: "op-1", date: TODAY, entryId: "v1-s1" }).duplicate, false);
});

// ---- Whole-branch review fixes (2026-12-19) ----

test("开盘买 goes in held when the 09:25 quote time does not move, and out at 09:30:00", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [openBuy()] }) });
  const open = kaisaOpen("09:25:03", 330);
  s.look("09:25:10", [open]);
  assert.deepEqual(ordersIn(s.fresh()), [], "the review is from 09:25:30");
  for (const at of ["09:25:30", "09:25:40", "09:29:50"]) s.look(at, [open]);
  const orders = ordersIn(s.fresh());
  assert.equal(orders.length, 1, "the open counts as current though its quote time did not move");
  const [order] = orders;
  assert.deepEqual([order.venue, order.releaseAt, order.priceCents], ["held", "09:30:00", 333]);
  assert.equal(s.entry().state, "placed");
  const status = () => s.account.view().orders.find((o) => o.id === order.id).status;
  assert.equal(status(), "压着");
  s.look("09:30:00", [open]);
  assert.deepEqual(cancelsIn(s.fresh()), [], "released at 09:30:00, not taken back");
  assert.equal(status(), "挂着", "out at 09:30:00");
  assert.equal(s.entry().state, "placed");
});

test("开盘买 is not placed from a look whose quote is still from before 09:25", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [openBuy()] }) });
  // A quote from 09:24:58 (its fields as an open would show them): not the open.
  const before = kaisaOpen("09:24:58", 330);
  s.look("09:25:30", [before]);
  s.look("09:25:40", [before]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  s.look("09:30:00", [before]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["done", "开盘买 09:30 前没下成"]);
});

test("首封才买: a gap after the stock was watched since the auction makes a break unknowable", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ params: { windowStart: "09:30", firstSealOnly: true } })] }) });
  s.look("09:20:00", [kaisa("09:20:00", { open: 0, volume: 0, bids: [[315, 1_000], [0, 0]], asks: [[315, 1_000]] })]);
  s.look("09:40:00", [kaisa("09:40:00", { last: 320, high: 325 })]);
  s.bad("09:40:03");
  s.bad("09:42:00");
  // After the gap: sealed with its high at the limit (it may have sealed, broken and sealed again unseen).
  s.look("09:44:00", [sealed("09:44:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "看不清今天炸没炸过，按炸过算"]);
});

test("首封才买: the pool's 炸板 count counts though the day state saw no break", async (t) => {
  const pool = { facts: async (symbols) => new Map(symbols.map((symbol) => [symbol, { brokenCount: 1, inUpPool: true }])) };
  const s = setup(t, { plan: cleanPlan({ buys: [cleanBuy({ params: { windowStart: "10:00", firstSealOnly: true } })] }), pool });
  // First seen sealed after the open: no break in the day state, and the pool is asked for it.
  s.look("09:45:00", [sealed("09:45:00")]);
  await new Promise((resolve) => setImmediate(resolve));
  s.look("10:00:00", [sealed("10:00:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "今天炸过板"]);
});

test("a fully filled entry stays placed when the mode changes", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip()] }) });
  s.look("10:00:00", [kaisa("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  s.look("10:00:03", [kaisa("10:00:03", { last: 298, low: 298, bids: [[297, 1_000_000]], asks: [[298, 1_000_000]] })]);
  assert.equal(s.fold().orders.get(order.id).filled, order.qty, "fully filled");
  s.stage = "退潮";
  s.look("10:00:06", [kaisa("10:00:06")]);
  assert.deepEqual([s.entry().state, s.entry().why], ["placed", null]);
  assert.ok(!s.plans().some((r) => r.kind === "entry" && r.entryId === "v1-b1" && r.state === "paused"), "never recorded as paused");
});

test("an unreadable plans' ledger takes the plan's resting buys out, with a why", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [dip()] }) });
  s.look("10:00:00", [kaisa("10:00:00")]);
  const [order] = ordersIn(s.fresh());
  s.store.appendLine("paper-plans.jsonl", "{damaged");
  s.restart("10:00:03");
  assert.equal(s.planBook.readable(), false);
  s.look("10:00:03", [kaisa("10:00:03")]);
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => [r.orderId, r.why]), [[order.id, "预案账本读不出来，预案的买单先撤"]]);
});

test("09:25:30 with nothing to watch still marks the day reviewed", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [], holds: [] }) });
  s.bad("09:25:20", { fetched: false });
  assert.equal(s.executor.state(TODAY).reviewed, false);
  s.bad("09:25:30", { fetched: false });
  assert.equal(s.executor.state(TODAY).reviewed, true);
  // A failed look (asked, nothing came) is no review.
  const failed = setup(t, { plan: cleanPlan({ buys: [], holds: [] }) });
  failed.bad("09:25:30");
  assert.equal(failed.executor.state(TODAY).reviewed, false);
});

test("a version from the evening before counts as before the open", () => {
  assert.equal(effectiveBeforeOpen({ date: TODAY, effectiveAt: `${FRIDAY}T21:00:00+08:00` }), true, "Friday 21:00 is before Monday 09:30");
  assert.equal(effectiveBeforeOpen({ date: TODAY, effectiveAt: `${TODAY}T09:29:59+08:00` }), true);
  assert.equal(effectiveBeforeOpen({ date: TODAY, effectiveAt: `${TODAY}T09:30:00+08:00` }), false);
  assert.equal(effectiveBeforeOpen({ date: TODAY, effectiveAt: `${TODAY}T13:00:00+08:00` }), false);
});

test("from 09:30 a queue is not adopted by an entry still waiting for its auction review", (t) => {
  const s = setup(t, { plan: cleanPlan({ buys: [board()] }) });
  s.look("09:15:00", [kaisaSealed("09:15:00")]);
  s.look("09:19:45", [kaisaSealed("09:19:45")]);
  s.look("09:25:03", [yiZiOpen("09:25:03")]);
  s.look("09:29:40", [yiZiOpen("09:29:40")]);
  // The auction version comes after the last look before 09:30: its 打板 is reviewed at its next look.
  const plan2 = cleanPlan({ buys: [cleanBuy({ require: [{ kind: "oneWord", is: true }] })] });
  s.version(plan2, 2, "09:29:50");
  assert.equal(s.entry("v2-b1").state, "waitingAuction");
  s.fresh();
  s.look("09:30:03", [yiZiOpen("09:30:03")]);
  assert.deepEqual(s.plans().filter((r) => r.kind === "adopt"), [], "not adopted before its review");
  assert.deepEqual(cancelsIn(s.fresh()).map((r) => [r.orderId, r.why]), [[kaisaId(1), "换了新一版"]]);
});

// ---- Follow-up round: gaps across a restart, waiting for the pool ----

const firstSeal = () => cleanPlan({ buys: [cleanBuy({ params: { windowStart: "09:30", firstSealOnly: true } })] });
const auctionBook = (at) => kaisa(at, { open: 0, volume: 0, bids: [[315, 1_000], [0, 0]], asks: [[315, 1_000]] });
const failedLook = (at) => ({ at: instant(at), fetched: instant(at), ok: false, stale: false, books: new Map() });
// Looks every 3 s from 09:30:00 to `to` (exclusive), the stock below the limit.
function denseLooks(to) {
  const out = [];
  for (let ms = instant("09:30:00").getTime(); ms < instant(to).getTime(); ms += 3_000) {
    const { clock } = beijingClock(ms);
    out.push(look(clock, [kaisa(clock, { last: 320, high: 325 })]));
  }
  return out;
}
const beijingClock = (ms) => ({ clock: new Date(ms + 8 * 3_600_000).toISOString().slice(11, 19) });
const iso = (clock) => `${TODAY}T${clock}+08:00`;

test("a restart replays the tape's gaps: a long stretch between looks keeps a break unknowable", (t) => {
  const s = setup(t, { plan: firstSeal() });
  const tape = [look("09:20:00", [auctionBook("09:20:00")]), look("09:40:00", [kaisa("09:40:00", { last: 320, high: 325 })])];
  for (const l of tape) { s.at(beijingClock(l.at.getTime()).clock); s.account.onLook(l); }
  s.account.noteGap(iso("09:40:00"), iso("09:43:00"));
  s.restart("09:43:30");
  s.account.rebuildDay(tape);
  s.look("09:44:00", [sealed("09:44:00")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "看不清今天炸没炸过，按炸过算"]);
});

test("a restart replays the tape's gaps: a failed look keeps a break unknowable", (t) => {
  const s = setup(t, { plan: firstSeal() });
  const tape = [look("09:29:58", [kaisa("09:29:58", { last: 320, high: 325 })]), ...denseLooks("09:31:00"), failedLook("09:31:00"),
    look("09:31:03", [kaisa("09:31:03", { last: 320, high: 325 })])];
  for (const l of tape) { s.at(beijingClock(l.at.getTime()).clock); s.account.onLook(l); }
  s.restart("09:31:05");
  s.account.rebuildDay(tape);
  s.look("09:31:06", [sealed("09:31:06")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "看不清今天炸没炸过，按炸过算"]);
});

// Watched from 09:29:58 on, one failed look at 09:30:30, sealed from 09:30:33.
function afterOneFailedLook(t, pool) {
  const s = setup(t, { plan: firstSeal(), pool });
  s.look("09:29:58", [kaisa("09:29:58", { last: 320, high: 325 })]);
  for (const l of denseLooks("09:30:30")) { s.at(beijingClock(l.at.getTime()).clock); s.account.onLook(l); }
  s.bad("09:30:30");
  s.look("09:30:33", [sealed("09:30:33")]);
  return s;
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("one failed look: the pool says 0 breaks, so 首封才买 fires", async (t) => {
  const asked = [];
  const s = afterOneFailedLook(t, { facts: async (symbols) => { asked.push(symbols); return new Map(symbols.map((x) => [x, { brokenCount: 0, inUpPool: true }])); } });
  assert.deepEqual(ordersIn(s.fresh()), [], "the first sealed look waits for the pool");
  assert.equal(s.entry().state, "waiting");
  await settled();
  assert.deepEqual(asked, [["sz000796"]], "asked once, after the gap");
  s.look("09:30:36", [sealed("09:30:36")]);
  assert.equal(ordersIn(s.fresh()).length, 1);
  assert.equal(s.entry().state, "placed");
});

test("one failed look: the pool says it broke, so 首封才买 is void", async (t) => {
  const s = afterOneFailedLook(t, { facts: async (symbols) => new Map(symbols.map((x) => [x, { brokenCount: 1, inUpPool: true }])) });
  await settled();
  s.look("09:30:36", [sealed("09:30:36")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "今天炸过板"]);
});

test("one failed look: no pool answer within 60 s, so a break counts as unknowable", async (t) => {
  let calls = 0;
  const s = afterOneFailedLook(t, { facts: () => { calls += 1; return new Promise(() => {}); } });
  await settled();
  s.look("09:31:00", [sealed("09:31:00")]);
  s.look("09:31:32", [sealed("09:31:32")]);
  assert.deepEqual(ordersIn(s.fresh()), []);
  assert.equal(s.entry().state, "waiting", "59 s after it was first asked about");
  s.look("09:31:33", [sealed("09:31:33")]);
  assert.deepEqual([s.entry().state, s.entry().why], ["void", "看不清今天炸没炸过，按炸过算"]);
  assert.equal(calls, 1, "asked once for the loss");
});

test("one failed look: a pool answer received before the loss of sight does not count", async (t) => {
  const pool = (receivedAt) => ({ facts: async (symbols) => new Map(symbols.map((x) => [x, { brokenCount: 0, inUpPool: true, receivedAt }])) });
  // Lost sight at 09:30:30; the pool shown was fetched at 09:29:00: a break in the gap is not in it.
  const stale = afterOneFailedLook(t, pool(iso("09:29:00")));
  await settled();
  stale.look("09:30:36", [sealed("09:30:36")]);
  assert.deepEqual(ordersIn(stale.fresh()), []);
  assert.equal(stale.entry().state, "waiting", "still waiting within the 60 s");
  stale.look("09:31:33", [sealed("09:31:33")]);
  assert.deepEqual([stale.entry().state, stale.entry().why], ["void", "看不清今天炸没炸过，按炸过算"]);

  // Fetched after the loss of sight: 0 breaks fires.
  const fresh = afterOneFailedLook(t, pool(iso("09:30:32")));
  await settled();
  fresh.look("09:30:36", [sealed("09:30:36")]);
  assert.equal(ordersIn(fresh.fresh()).length, 1);
});

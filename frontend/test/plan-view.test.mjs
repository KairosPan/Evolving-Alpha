import test from "node:test";
import assert from "node:assert/strict";
import { foldPlans } from "../plan-ledger.mjs";
import { NOTE, planDayOf, planView } from "../plan-view.mjs";
import { cleanBuy, cleanPlan, versionRecord } from "./fixtures/plan-fixtures.mjs";

const TODAY = "2026-12-21"; // a Monday, the target day of the fixtures
const EXITS = [{ kind: "noSeal" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];

// The design's §7.3 example with real names: 凯撒旅业 打板, 中青旅 竞价排板, 众信旅游 低吸,
// 首开股份 held, 地产 not done.
function examplePlan() {
  return cleanPlan({
    buys: [
      cleanBuy({
        modes: ["修复", "启动", "发酵"], params: { windowEnd: "10:30" },
        voidIf: [{ kind: "openChange", symbol: "sz000796", max: -2 }, { kind: "brokeToday", symbol: "sh600376" }],
        why: [{ text: "新线里身位最高", refs: ["L1-1"] }, { text: "昨天首封最早", refs: ["L1-2"] }],
      }),
      cleanBuy({
        id: "b2", symbol: "sh600138", name: "中青旅", method: "排板", fraction: 2, modes: ["修复", "启动", "发酵"],
        params: { minSealWan: 8000, until: "10:30" }, identity: "补涨", line: "L1",
        why: [{ text: "隔夜有新消息", refs: ["N1"] }],
      }),
      cleanBuy({
        id: "b3", symbol: "sz002707", name: "众信旅游", method: "低吸", fraction: 1, modes: ["修复"],
        params: { prevPct: -3, windowStart: "09:35", windowEnd: "11:00" }, identity: "跟风", ownerDiffers: "所有者看成龙头，但昨天没封住",
      }),
    ],
    holds: [{
      symbol: "sh600376", name: "首开股份",
      exits: [{ kind: "auction", when: [{ kind: "openChange", max: -3 }] }, { kind: "at", time: "09:35", onlyUnsealed: true }, { kind: "stop", priceCents: 620 }, { kind: "days", n: 2 }],
    }],
    skips: [{ target: "L2", why: "还在震荡，等总龙表态" }],
  });
}

function dayOf(records) {
  return foldPlans(records).get(TODAY);
}

const v1 = (plan = examplePlan()) => versionRecord(plan);
const v2 = (plan = examplePlan()) => versionRecord(plan, { version: 2, at: "2026-12-21T08:56:00+08:00", round: "pre" });

// executor.state(date) of a version: every entry with its state and orders.
function stateOf(plan, version, states = {}) {
  const entries = [
    ...plan.buys.map((buy) => ({ entryId: `v${version}-${buy.id}`, kind: "buy", symbol: buy.symbol })),
    ...plan.holds.map((hold, i) => ({ entryId: `v${version}-h${i + 1}`, kind: "hold", symbol: hold.symbol })),
    ...plan.skips.map((_, i) => ({ entryId: `v${version}-s${i + 1}`, kind: "skip", symbol: null })),
  ].map((entry) => ({ state: "waiting", why: null, orderIds: [], ...entry, ...(states[entry.entryId] ?? {}) }));
  return { version, entries, reviews: [], reviewed: false };
}

// A PaperView's order of today.
function order(fields) {
  return {
    id: "o1", at: `${TODAY}T09:47:12+08:00`, side: "buy", symbol: "sz000796", name: "凯撒旅业", qty: 4_500, origin: "buy.p-20261221.v2-b1",
    priceCents: 675, how: "打板", by: "plan", status: "挂着", why: null, aheadShares: null, auctionAheadShares: null, releaseAt: null, cancelRequested: false, fills: [],
    ...fields,
  };
}

function paperOf({ orders = [], positions = [] } = {}) {
  return { simulated: true, today: TODAY, orders, positions };
}

const held = {
  symbol: "sh600376", name: "首开股份", qty: 1_000, sellableQty: 1_000, costCents: 372, lastCents: 380, pct: 2.15, board: "封着",
  boughtToday: false, rules: [{ kind: "stop", text: "跌到 6.20 就卖" }], fallback: false, from: null,
};

const rounds = (none = null) => ({ date: TODAY, note: null, running: [], none });
const model = { enabled: true, date: TODAY, runs: 2, max: 7, last: null };

function viewOf(fields = {}) {
  const plan = examplePlan();
  return planView({
    today: TODAY, clock: "09:27:00", phase: "no-orders", date: TODAY,
    plans: dayOf([v1(plan), v2(plan)]), state: stateOf(plan, 2), paper: paperOf({ positions: [held] }),
    rounds: rounds(), model, trial: TODAY, lineNames: { L1: "旅游", L2: "地产" },
    ...fields,
  });
}

test("the rows read as the design's example", () => {
  const view = viewOf();
  assert.equal(view.simulated, true);
  assert.equal(view.forDay, "今天");
  assert.equal(view.date, TODAY);
  assert.deepEqual(view.stance, { act: "做", why: "修复期只做最强的一只。" });
  assert.equal(view.none, null);
  const [b1, b2, b3, h1, s1] = view.rows;
  assert.deepEqual(view.rows.map((row) => [row.entryId, row.kind]), [
    ["v2-b1", "buy"], ["v2-b2", "buy"], ["v2-b3", "buy"], ["v2-h1", "hold"], ["v2-s1", "skip"],
  ]);
  assert.equal(b1.head, "凯撒旅业  打板  3 成");
  assert.equal(b1.sub, "10:30 前首封才买");
  assert.equal(b2.head, "中青旅  竞价排板  2 成");
  assert.match(b2.sub, /09:15 挂涨停价排队/);
  assert.match(b2.sub, /09:19:45 竞价不在涨停、或竞价封单不到 8,000 万就撤/);
  assert.match(b2.sub, /开盘一字没排到的，在板上排到 10:30/);
  assert.equal(b3.sub, "09:35–11:00 挂昨收 −3% 等回落");
  assert.deepEqual(b1.detail.modes, ["修复", "启动", "发酵"]);
  assert.deepEqual(b1.detail.voidIf, ["凯撒旅业 竞价涨幅不到 −2%", "首开股份 今天炸过板"]);
  assert.deepEqual(b1.detail.require, []);
  assert.deepEqual(b1.detail.exits, ["收盘没板明天卖", "跌到成本 −5% 就卖", "最多拿 3 天"]);
  assert.deepEqual(b1.detail.why, [{ text: "新线里身位最高", refs: ["L1-1"] }, { text: "昨天首封最早", refs: ["L1-2"] }]);
  assert.equal(b1.detail.line, "旅游");
  assert.equal(b1.detail.identity, "总龙");
  assert.equal(b3.detail.ownerDiffers, "所有者看成龙头，但昨天没封住");
  assert.equal(h1.head, "首开股份");
  assert.equal(h1.sub, "竞价卖：竞价涨幅不到 −3%；09:35 没封板就卖；跌到 6.20 就卖；最多拿 2 天");
  assert.equal(s1.head, "地产这条线");
  assert.equal(s1.sub, "还在震荡，等总龙表态");
});

test("a stock the plan only mentions is called by the name its evidence has, and by its code without one", () => {
  const plan = examplePlan();
  plan.buys[0].require = [{ kind: "changeNow", symbol: "sz002050", min: 3 }];
  plan.buys[0].voidIf = [{ kind: "sealedNow", symbol: "sz002017" }, { kind: "brokeToday", symbol: "sh600376" }];
  plan.skips = [{ target: "sz002017", why: "不追明牌补涨。" }, { target: "L2", why: "还在震荡。" }];
  const read = (stockNames) => {
    const { rows } = viewOf({ plans: dayOf([v1(plan)]), state: stateOf(plan, 1), stockNames });
    return { ...rows[0].detail, skips: rows.filter((row) => row.kind === "skip").map((row) => row.head) };
  };
  const named = read({ sz002050: "三花智控", sz002017: "东信和平", sh600376: "首开" });
  assert.deepEqual(named.require, ["三花智控 涨幅不少于 +3%"]);
  assert.deepEqual(named.voidIf, ["东信和平 封着板", "首开股份 今天炸过板"], "a stock the plan names keeps the plan's name");
  assert.deepEqual(named.skips, ["东信和平", "地产这条线"]);
  const bare = read(undefined);
  assert.deepEqual([bare.require, bare.voidIf[0], bare.skips], [["sz002050 涨幅不少于 +3%"], "sz002017 封着板", ["sz002017", "地产这条线"]]);
});

test("each status from the ledgers", () => {
  const plan = examplePlan();
  const fill = { at: `${TODAY}T09:51:03+08:00`, priceCents: 675, qty: 4_500, how: "排队排到", feesCents: 5 };
  const view = viewOf({
    clock: "09:27:00",
    state: stateOf(plan, 2, {
      "v2-b1": { state: "placed", orderIds: ["o1"] },
      "v2-b2": { state: "placed", orderIds: ["o2"] },
      "v2-b3": { state: "paused", why: "这条暂停（现在是退潮）" },
    }),
    paper: paperOf({
      positions: [held],
      orders: [
        order({ id: "o1", status: "已成交", fills: [fill] }),
        order({ id: "o2", symbol: "sh600138", name: "中青旅", origin: "buy.p-20261221.v2-b2", how: "排板", status: "排队中", aheadShares: 28_000_000 }),
      ],
    }),
  });
  const [b1, b2, b3, h1, s1] = view.rows;
  assert.equal(b1.status, "已成交 09:51  4,500 股 @6.75");
  // A queue on a 排板 means the open was 一字 and it did not fill.
  assert.equal(b2.status, "开盘一字没排到，还在板上排，前面 28 万手");
  assert.equal(b3.status, "暂停（现在是退潮）");
  assert.equal(h1.status, "拿着 1,000 股（封着）");
  assert.equal(s1.status, null);

  const later = (states, orders, clock = "10:05:00") => viewOf({ clock, phase: "continuous", state: stateOf(plan, 2, states), paper: paperOf({ orders }) });
  const rows = later(
    { "v2-b1": { state: "placed", orderIds: ["o1"] }, "v2-b2": { state: "void", why: "09:19:45 条件不成立：竞价不在涨停" }, "v2-b3": { state: "waiting" } },
    [order({ id: "o1", status: "挂着" })],
  ).rows;
  assert.equal(rows[0].status, "已挂单");
  assert.equal(rows[1].status, "作废：09:19:45 条件不成立：竞价不在涨停");
  assert.equal(rows[2].status, "等条件");
  assert.equal(rows[3].status, "不在手里了");

  // An order by the entry's origin, and an owner's cancel that ended the entry.
  const ended = later(
    { "v2-b1": { state: "done", why: "所有者撤了这张单" }, "v2-b2": { state: "done", why: "下的单没成交，时间过了" } },
    [order({ id: "o1", status: "已撤", why: "所有者撤单" })],
  ).rows;
  assert.equal(ended[0].status, "没成交：所有者撤了这张单");
  assert.equal(ended[1].status, "没成交：下的单没成交，时间过了");

  // Before the open: 排板 and 竞价买 wait for the auction, an entry for the 09:25:30 review too.
  const early = viewOf({
    clock: "09:00:00", phase: "pre",
    state: stateOf(plan, 2, { "v2-b1": { state: "waitingAuction" }, "v2-b2": { state: "waiting" } }),
  }).rows;
  assert.equal(early[0].status, "等竞价");
  assert.equal(early[1].status, "等竞价");
  assert.equal(early[2].status, "等条件");
  const told = viewOf({ clock: "09:00:00", phase: "pre", state: stateOf(plan, 2, { "v2-b2": { state: "waiting", why: "现金不够" } }) }).rows;
  assert.equal(told[1].status, "等竞价（现金不够）");

  // In the auction before the match; a 开盘买 held until 09:30; a part filled.
  const inAuction = later(
    { "v2-b1": { state: "placed", orderIds: ["o1"] }, "v2-b2": { state: "placed", orderIds: ["o2"] }, "v2-b3": { state: "placed", orderIds: ["o3"] } },
    [
      order({ id: "o1", status: "压着", releaseAt: "09:30:00", how: "开盘买" }),
      order({ id: "o2", symbol: "sh600138", origin: "buy.p-20261221.v2-b2", how: "排板", status: "在竞价里", auctionAheadShares: 28_000_000 }),
      order({ id: "o3", symbol: "sz002707", origin: "buy.p-20261221.v2-b3", how: "低吸", status: "部分成交", qty: 3_000, fills: [{ ...fill, qty: 1_000, priceCents: 1_120 }] }),
    ],
    "09:26:00",
  ).rows;
  assert.equal(inAuction[0].status, "压着，09:30 报出");
  assert.equal(inAuction[1].status, "在竞价里排着，前面还有 28 万手");
  const uncounted = later(
    { "v2-b2": { state: "placed", orderIds: ["o2"] } },
    [order({ id: "o2", symbol: "sh600138", origin: "buy.p-20261221.v2-b2", how: "排板", status: "在竞价里" })],
    "09:16:00",
  ).rows;
  assert.equal(uncounted[1].status, "在竞价里排着");
  assert.equal(inAuction[2].status, "已成交 09:51  1,000 股 @11.20，还有 2,000 股挂着");

  // After the open a 排板 still queuing is on the board.
  const onBoard = later(
    { "v2-b2": { state: "placed", orderIds: ["o2"] } },
    [order({ id: "o2", symbol: "sh600138", origin: "buy.p-20261221.v2-b2", how: "排板", status: "排队中", aheadShares: 350_000 })],
  ).rows;
  assert.equal(onBoard[1].status, "开盘一字没排到，还在板上排，前面 3,500 手");
});

test("an order the ledger moved to another entry is not this entry's by its origin", () => {
  const plan = examplePlan();
  const view = viewOf({
    state: stateOf(plan, 2, { "v2-b1": { state: "waiting" }, "v2-b2": { state: "placed", orderIds: ["o9"] } }),
    // o9 was placed for v1-b1's 打板 and adopted by v2-b2; o8 names v2-b1 and nobody took it.
    paper: paperOf({
      orders: [
        order({ id: "o9", origin: "buy.p-20261221.v2-b1", status: "挂着" }),
        order({ id: "o8", origin: "buy.p-20261221.v2-b3", status: "挂着" }),
      ],
    }),
  });
  assert.equal(view.rows[0].status, "等条件");
  assert.equal(view.rows[1].status, "已挂单");
  assert.equal(view.rows[2].status, "已挂单");
});

test("after the close it is the next trading day's", () => {
  const friday = "2026-12-18";
  assert.equal(planDayOf({ today: friday, phase: "after" }), TODAY);
  assert.equal(planDayOf({ today: friday, phase: "close-auction" }), friday);
  assert.equal(planDayOf({ today: "2026-12-19", phase: "closed" }), TODAY);
  assert.equal(planDayOf({ today: TODAY, phase: "pre" }), TODAY);

  const plan = examplePlan();
  const view = planView({
    today: friday, clock: "20:50:00", phase: "after", plans: dayOf([v1(plan)]), state: stateOf(plan, 1), paper: paperOf(),
    rounds: rounds(), model, trial: TODAY,
  });
  assert.equal(view.forDay, "下一个交易日");
  assert.equal(view.date, TODAY);
  assert.equal(view.made, "预案 20:42 定");
  assert.equal(view.rows[0].entryId, "v1-b1");
  assert.equal(view.rows[0].status, "等条件");
  assert.equal(view.rows[4].head, "L2 这条线"); // no line names given
});

test("no plan: none says why", () => {
  const empty = foldPlans([]).get(TODAY);
  const none = planView({
    today: TODAY, clock: "09:10:00", phase: "pre", plans: empty, state: { version: null, entries: [], reviews: [], reviewed: false },
    paper: paperOf(), rounds: rounds("今天没有预案：模型这一轮没成（超时）"), model, trial: null,
  });
  assert.equal(none.none, "今天没有预案：模型这一轮没成（超时）");
  assert.deepEqual(none.rows, []);
  assert.equal(none.stance, null);
  assert.equal(none.made, null);

  const notYet = planView({ today: TODAY, clock: "08:00:00", phase: "pre", plans: undefined, state: undefined, paper: null, rounds: rounds("今天还没有预案"), model, trial: null });
  assert.equal(notYet.none, "今天还没有预案");
  const off = planView({ today: TODAY, clock: "08:00:00", phase: "pre", rounds: rounds("今天还没有预案"), model: { ...model, enabled: false }, trial: null });
  assert.equal(off.none, "今天没有预案：预案的模型关着");
  // The model's status of another day says nothing about today.
  const stale = planView({ today: TODAY, clock: "08:00:00", phase: "pre", rounds: rounds("今天还没有预案"), model: { ...model, date: "2026-12-18", runs: 7 }, trial: null });
  assert.equal(stale.none, "今天还没有预案");
  const spent = planView({ today: TODAY, clock: "10:00:00", phase: "continuous", rounds: rounds("今天还没有预案"), model: { ...model, runs: 7 }, trial: null });
  assert.equal(spent.none, "今天没有预案：今天的模型轮数用完了");

  // The next trading day's: the latest round on record that did not come through, or the close round running.
  const failed = { v: 1, kind: "round", id: `${TODAY}:close:1`, at: "2026-12-18T21:31:00+08:00", date: TODAY, round: "close", try: 1, run: null, ok: false, code: "LATE", why: "交晚了" };
  const after = (fields) => planView({ today: "2026-12-18", clock: "21:40:00", phase: "after", rounds: rounds(), model, trial: null, ...fields });
  assert.equal(after({ plans: dayOf([failed]) }).none, "下一个交易日没有预案：交晚了");
  assert.equal(after({ plans: dayOf([failed]), rounds: { ...rounds(), running: ["close"] } }).none, "下一个交易日的预案在做（盘后那一轮在跑）");
  assert.equal(after({}).none, "下一个交易日还没有预案");
});

test("made says when each version came", () => {
  assert.equal(viewOf().made, "预案 20:42 定，08:56 改过");
  const plan = examplePlan();
  const midday = versionRecord(plan, { version: 3, at: "2026-12-21T11:41:00+08:00", effectiveAt: "2026-12-21T13:00:00+08:00", round: "midday" });
  // The midday version is not in force until 13:00: the rows are v2's.
  const view = viewOf({ clock: "11:50:00", phase: "lunch", plans: dayOf([v1(plan), v2(plan), midday]) });
  assert.equal(view.made, "预案 20:42 定，08:56、11:41 改过（11:41 那一版 13:00 起用）");
  assert.equal(view.rows[0].entryId, "v2-b1");
});

test("while a round of today runs and nothing is in force, it says which, not that there is no plan or that the last one failed", () => {
  const view = (rounds) => planView({ today: TODAY, clock: "11:40:00", phase: "lunch", plans: undefined, state: undefined, paper: null, rounds, model, trial: null });
  assert.equal(view({ none: "今天没有预案：模型这一轮没成（超时了）", running: ["midday"] }).none, "午间那一轮在跑，还没交上来");
  assert.equal(view({ none: "今天还没有预案", running: ["pre"] }).none, "盘前那一轮在跑，还没交上来");
  // The close round makes the next day's.
  assert.equal(view({ none: "今天还没有预案", running: ["close"] }).none, "今天还没有预案");
});

test("a version handed in but not in force yet is not called no plan", () => {
  const plan = examplePlan();
  const midday = versionRecord(plan, { version: 1, at: "2026-12-21T11:36:00+08:00", effectiveAt: "2026-12-21T13:00:00+08:00", round: "midday" });
  const view = viewOf({ clock: "11:53:00", phase: "lunch", plans: dayOf([midday]), rounds: { none: "今天还没有预案" } });
  assert.equal(view.none, "午间那一版 13:00 起用，现在还没有生效的预案");
  assert.deepEqual(view.rows, []);
  // From 13:00 it is in force: its rows, no note.
  const later = viewOf({ clock: "13:00:00", phase: "continuous", plans: dayOf([midday]) });
  assert.equal(later.rows.length > 0, true);
});

test("trial for the first three trading days", () => {
  assert.equal(viewOf({ trial: TODAY }).trial, true);
  assert.equal(viewOf({ trial: "2026-12-17" }).trial, true); // Thu, Fri, Mon
  assert.equal(viewOf({ trial: "2026-12-16" }).trial, false); // Wed, Thu, Fri done
  assert.equal(viewOf({ trial: null }).trial, true); // the first plan is still to come
  assert.equal(viewOf({ trial: "2025-12-01" }).trial, false); // the calendar cannot count from there
});

test("holds cannot be voided, buys and skips can", () => {
  const plan = examplePlan();
  const view = viewOf({ state: stateOf(plan, 2, { "v2-b2": { state: "void", why: "所有者作废" }, "v2-b3": { state: "done", why: "到收盘条件没到" } }) });
  assert.deepEqual(view.rows.map((row) => [row.entryId, row.canVoid]), [
    ["v2-b1", true], ["v2-b2", false], ["v2-b3", false], ["v2-h1", false], ["v2-s1", true],
  ]);
  const voided = viewOf({ state: stateOf(plan, 2, { "v2-s1": { state: "void", why: "所有者作废" } }) });
  assert.equal(voided.rows[4].canVoid, false);
  assert.equal(voided.rows[4].status, "作废：所有者作废");
  // A hold's ledger record says its exits were registered, not that it is over.
  const hold = viewOf({ state: stateOf(plan, 2, { "v2-h1": { state: "done", why: "卖法登记好了" } }) }).rows[3];
  assert.equal(hold.status, "拿着 1,000 股（封着）");
  const notRegistered = viewOf({ state: stateOf(plan, 2, { "v2-h1": { state: "done", why: "卖法登记不上：没有这只" } }) }).rows[3];
  assert.equal(notRegistered.status, "拿着 1,000 股（封着）；卖法登记不上：没有这只");
});

test("a hold's status follows its position and today's sells", () => {
  const plan = examplePlan();
  const sell = (fields) => order({ id: "s1", side: "sell", symbol: "sh600376", name: "首开股份", origin: "exit.x", how: "到点卖", by: "rule", ...fields });
  const rowOf = (positions, orders) => viewOf({ phase: "continuous", clock: "10:00:00", paper: paperOf({ positions, orders }) }).rows[3];
  assert.equal(rowOf([], [sell({ status: "已成交", qty: 1_000, fills: [{ at: `${TODAY}T09:35:02+08:00`, priceCents: 381, qty: 1_000 }] })]).status, "卖了 09:35  1,000 股 @3.81");
  assert.equal(rowOf([held], [sell({ status: "压着", releaseAt: "09:30:00" })]).status, "拿着 1,000 股（封着）；卖单压着，09:30 报出");
  assert.equal(rowOf([{ ...held, board: null }], [sell({ status: "挂着" })]).status, "拿着 1,000 股；卖单挂着");
  // 照旧: the exits are the ones registered on the position.
  const same = cleanPlan({ buys: [], holds: [{ symbol: "sh600376", name: "首开股份", exits: "照旧" }] });
  const view = viewOf({ plans: dayOf([v1(same)]), state: stateOf(same, 1), paper: paperOf({ positions: [held] }) });
  assert.equal(view.rows[0].sub, "照旧：跌到 6.20 就卖");
  assert.deepEqual(view.rows[0].detail.exits, ["跌到 6.20 就卖"]);
  assert.deepEqual(view.stance, { act: "空仓", why: "看不清，先不做。" });
});

test("the note is always there", () => {
  assert.equal(NOTE, "这是系统给自己的模拟账户定的操作，成交是模拟的。");
  assert.equal(viewOf().note, NOTE);
  assert.equal(planView({ today: TODAY, clock: "08:00:00", phase: "pre", rounds: rounds("今天还没有预案"), model, trial: null }).note, NOTE);
});

test("trialDay counts the trial's days; stopped is the account's 停手", () => {
  assert.equal(viewOf({ trial: TODAY }).trialDay, 1);
  assert.equal(viewOf({ trial: "2026-12-18" }).trialDay, 2); // Fri, Mon
  assert.equal(viewOf({ trial: "2026-12-17" }).trialDay, 3); // Thu, Fri, Mon
  assert.equal(viewOf({ trial: "2026-12-16" }).trialDay, null);
  assert.equal(viewOf({ trial: null }).trialDay, null, "no plan yet: a trial without a day");
  assert.equal(viewOf().stopped, null, "an account view without the switch says nothing");
  assert.equal(viewOf({ paper: { ...paperOf(), stopped: true } }).stopped, true);
  assert.equal(viewOf({ paper: { ...paperOf(), stopped: false } }).stopped, false);
  assert.equal(viewOf({ paper: null }).stopped, null);
});

test("a buy bought with nothing left in the market cannot be voided", () => {
  const plan = examplePlan();
  const fill = { at: `${TODAY}T09:51:03+08:00`, priceCents: 675, qty: 4_500 };
  const at = (orders) => viewOf({ clock: "10:05:00", phase: "continuous", state: stateOf(plan, 2, { "v2-b1": { state: "placed", orderIds: ["o1"] } }), paper: paperOf({ orders }) }).rows[0].canVoid;
  assert.equal(at([order({ id: "o1", status: "已成交", fills: [fill] })]), false);
  assert.equal(at([order({ id: "o1", status: "部分成交", fills: [{ ...fill, qty: 1_000 }] })]), true, "part of it is still in the market");
  assert.equal(at([order({ id: "o1", status: "挂着" })]), true);
});

test("the owner's identity: the same, different, or none set", () => {
  const rows = viewOf({ owners: { b1: "总龙", b3: "龙头" } }).rows;
  assert.deepEqual([rows[0].detail.ownerIdentity, rows[0].detail.ownerSame], ["总龙", true]);
  assert.deepEqual([rows[1].detail.ownerIdentity, rows[1].detail.ownerSame], [null, null]);
  assert.deepEqual([rows[2].detail.ownerIdentity, rows[2].detail.ownerSame, rows[2].detail.ownerDiffers], ["龙头", false, "所有者看成龙头，但昨天没封住"]);
  assert.deepEqual([rows[3].detail.ownerIdentity, rows[3].detail.ownerSame], [null, null], "a hold has none");
});

test("conditions in the block's words: signed percents, separated amounts, 不少于 for minimums", () => {
  const plan = examplePlan();
  plan.buys[1].require = [{ kind: "auctionAmount", symbol: "sh600138", minWan: 5000 }, { kind: "auctionSeal", minWan: 12000 }];
  plan.buys[1].voidIf = [{ kind: "openChange", symbol: "sh600138", max: 5 }, { kind: "changeNow", min: 2 }, { kind: "openChange", min: -2, max: 3 }];
  plan.buys[1].exits = [{ kind: "auction", when: [{ kind: "openChange", max: -3 }] }, { kind: "stop", pct: 5 }];
  const b2 = viewOf({ plans: dayOf([v1(plan), v2(plan)]) }).rows[1].detail;
  assert.deepEqual(b2.require, ["中青旅 竞价金额不少于 5,000 万", "竞价封单不少于 12,000 万"]);
  assert.deepEqual(b2.voidIf, ["中青旅 竞价涨幅不到 +5%", "涨幅不少于 +2%", "竞价涨幅在 −2% 到 +3% 之间"]);
  assert.deepEqual(b2.exits, ["竞价卖：竞价涨幅不到 −3%", "跌到成本 −5% 就卖"]);
});

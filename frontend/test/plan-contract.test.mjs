import test from "node:test";
import assert from "node:assert/strict";
import {
  ROUNDS, BUY_METHODS, AUCTION_CONDITIONS, CONTINUOUS_CONDITIONS, MAX_BUYS, MAX_SKIPS, MAX_CONDITIONS, MAX_WHY,
  PLAN_HINT, EXAMPLE_TEXT, planIdOf, validatePlan, buildPlanExample, toIntent, ownConditions, evidenceIds, ownerIdentityOf, ownerIdentityIn,
} from "../plan-contract.mjs";
import { bookIds, evidenceFor, goodPlan } from "./fixtures/plan-fixtures.mjs";

const close = { round: "close", bookIds };

// The good plan with its first buy changed by `patch`.
function withBuy(patch) {
  const plan = goodPlan();
  plan.buys[0] = { ...plan.buys[0], ...patch };
  return plan;
}
function withHold(patch) {
  const plan = goodPlan();
  plan.holds[0] = { ...plan.holds[0], ...patch };
  return plan;
}

function refused(fn, category, ...patterns) {
  assert.throws(fn, (e) => {
    assert.ok(e instanceof RangeError, `not a RangeError: ${e}`);
    assert.equal(e.category, category, `category ${e.category}: ${e.message}`);
    for (const pattern of patterns) assert.match(e.message, pattern);
    return true;
  });
}
const passes = (plan, evidence = evidenceFor(), opts = close) => validatePlan(plan, evidence, opts);

test("the words are fixed", () => {
  assert.deepEqual(ROUNDS, ["close", "pre", "auction", "midday"]);
  assert.deepEqual(BUY_METHODS, ["排板", "竞价买", "开盘买", "打板", "低吸"]);
  assert.deepEqual(AUCTION_CONDITIONS, ["openChange", "oneWord", "auctionAmount", "auctionSeal"]);
  assert.deepEqual(CONTINUOUS_CONDITIONS, ["sealedNow", "brokeToday", "changeNow"]);
  assert.deepEqual([MAX_BUYS, MAX_SKIPS, MAX_CONDITIONS, MAX_WHY], [5, 8, 3, 3]);
  assert.equal(EXAMPLE_TEXT, "格式示例：这里写你自己的话。");
  assert.match(PLAN_HINT, /不是指令/);
  for (const word of ["stance", "buys", "holds", "skips", "require", "voidIf", "exits", "ownerDiffers"]) assert.ok(PLAN_HINT.includes(word), word);
  assert.equal(planIdOf("2026-12-21"), "p-20261221");
  assert.throws(() => planIdOf("20261221"), TypeError);
});

test("a good plan comes back cleaned, names taken from the evidence", () => {
  const plan = passes(goodPlan());
  assert.equal(plan.buys[0].name, "凯撒旅业");
  assert.equal(plan.buys[0].ownerDiffers, null);
  assert.deepEqual(plan.buys[0].params, { windowEnd: "10:30" });
  assert.equal(plan.holds[0].exits, "照旧");
  assert.equal(plan.holds[0].name, "首开股份");
  assert.deepEqual(plan.skips, [{ target: "L2", why: "地产线没有接力。" }]);
  assert.deepEqual(plan.stance, { act: "做", why: "修复期只做最强的一只。" });
  // a JSON string in a fence is read the same; a name the model wrote is replaced by the evidence's
  const named = withBuy({ name: "别的名字" });
  assert.equal(passes("```json\n" + JSON.stringify(named) + "\n```").buys[0].name, "凯撒旅业");
  refused(() => passes("不是 JSON"), "SCHEMA");
  refused(() => passes({ ...goodPlan(), extra: 1 }), "SCHEMA", /extra/);
});

test("the evidence read back from JSON is checked the same (ids rebuilt or given)", () => {
  const evidence = JSON.parse(JSON.stringify(evidenceFor()));
  assert.equal(evidence.ids, undefined);
  assert.ok(evidenceIds(evidence).has("L1-1"));
  assert.ok(evidenceIds(evidence).has("A"));
  assert.equal(passes(goodPlan(), evidence).buys[0].name, "凯撒旅业");
  refused(() => passes(withBuy({ why: [{ text: "看线。", refs: ["L9"] }] }), evidence), "REFERENCE", /L9/);
  // explicit ids win over both
  refused(() => validatePlan(goodPlan(), evidence, { ...close, ids: ["L1"] }), "REFERENCE", /L1-1/);
});

test("the five methods with their params", () => {
  const ok = [
    { method: "排板", params: {} },
    { method: "排板", params: { until: "09:30", minSealWan: 5000 } },
    { method: "竞价买", params: { min: -2, max: 5, minAmountWan: 3000, markupPct: 3 } },
    { method: "开盘买", params: { max: 8, chasePct: 2 } },
    { method: "打板", params: {} },
    { method: "打板", params: { windowStart: "09:30", windowEnd: "14:50", firstSealOnly: false, minSealWan: 8000 } },
    { method: "低吸", params: { priceCents: 330, windowStart: "10:00", windowEnd: "14:00" } },
    { method: "低吸", params: { prevPct: -3, windowStart: "13:00", windowEnd: "14:30" } },
  ];
  for (const patch of ok) assert.equal(passes(withBuy(patch)).buys[0].method, patch.method, JSON.stringify(patch));
  refused(() => passes(withBuy({ method: "半路", params: {} })), "SCHEMA", /排板/);
  refused(() => passes(withBuy({ method: "排板", params: { markupPct: 6 } })), "SCHEMA", /markupPct/);
  refused(() => passes(withBuy({ method: "竞价买", params: { min: -2, markupPct: 6 } })), "SCHEMA", /markupPct/);
  refused(() => passes(withBuy({ method: "竞价买", params: { minAmountWan: 3000 } })), "SCHEMA");
  refused(() => passes(withBuy({ method: "竞价买", params: { min: 5, max: -2 } })), "SCHEMA");
  refused(() => passes(withBuy({ method: "开盘买", params: { max: 8, chasePct: 4 } })), "SCHEMA", /chasePct/);
  refused(() => passes(withBuy({ method: "排板", params: { until: "09:25" } })), "SCHEMA", /until/);
  refused(() => passes(withBuy({ method: "低吸", params: { priceCents: 330, prevPct: -3, windowStart: "10:00", windowEnd: "14:00" } })), "SCHEMA");
  refused(() => passes(withBuy({ method: "低吸", params: { windowStart: "10:00", windowEnd: "14:00" } })), "SCHEMA");
  refused(() => passes(withBuy({ method: "低吸", params: { priceCents: 330 } })), "SCHEMA", /windowStart/);
  refused(() => passes(withBuy({ params: { windowEnd: "15:10" } })), "SCHEMA", /windowEnd/);
  refused(() => passes(withBuy({ params: { windowEnd: "12:00" } })), "SCHEMA", /windowEnd/);
  refused(() => passes(withBuy({ params: { windowStart: "10:00", windowEnd: "09:45" } })), "SCHEMA");
  refused(() => passes(withBuy({ params: { firstSealOnly: "是" } })), "SCHEMA");
  refused(() => passes(withBuy({ fraction: 0 })), "SCHEMA");
  refused(() => passes(withBuy({ fraction: 11 })), "SCHEMA");
  refused(() => passes(withBuy({ fraction: 2.5 })), "SCHEMA");
});

test("the low-suck price must sit inside the day's limits", () => {
  const low = (params) => withBuy({ method: "低吸", params: { windowStart: "10:00", windowEnd: "14:00", ...params } });
  refused(() => passes(low({ priceCents: 300 })), "RULE", /3\.04/, /3\.72/);
  refused(() => passes(low({ priceCents: 373 })), "RULE", /3\.04/, /3\.72/);
  for (const priceCents of [304, 305, 372]) assert.equal(passes(low({ priceCents })).buys[0].params.priceCents, priceCents);
  refused(() => passes(low({ prevPct: -11 })), "SCHEMA", /prevPct/);
  refused(() => passes(low({ priceCents: 3.3 })), "SCHEMA");
  assert.equal(passes(low({ prevPct: -10 })).buys[0].params.prevPct, -10);
});

test("a condition may watch a 创业板 stock that is in the evidence; a buy of it is refused", () => {
  const plan = passes(withBuy({ require: [{ kind: "sealedNow", symbol: "sz300750" }] }));
  assert.deepEqual(plan.buys[0].require, [{ kind: "sealedNow", symbol: "sz300750" }]);
  const exits = [{ kind: "auction", when: [{ kind: "oneWord", symbol: "sz300750", is: false }] }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  assert.deepEqual(passes(withHold({ exits })).holds[0].exits, exits);
  refused(() => passes(withBuy({ symbol: "sz300750", line: null, identity: "还看不出" })), "RULE", /不在交易范围/);
});

test("a code that is not in the evidence is refused, a name in its place too", () => {
  refused(() => passes(withBuy({ symbol: "sz000001" })), "REFERENCE", /sz000001/);
  refused(() => passes(withBuy({ symbol: "凯撒旅业" })), "REFERENCE", /代码/);
  refused(() => passes(withBuy({ require: [{ kind: "sealedNow", symbol: "sz000001" }] })), "REFERENCE", /sz000001/);
  refused(() => passes(withBuy({ voidIf: [{ kind: "changeNow", symbol: "首开股份", max: -3 }] })), "REFERENCE", /代码/);
  const exits = [{ kind: "auction", when: [{ kind: "oneWord", symbol: "sz000001", is: true }] }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  refused(() => passes(withBuy({ exits })), "REFERENCE", /sz000001/);
  refused(() => passes(withHold({ symbol: "sz000001" })), "REFERENCE", /sz000001/);
  refused(() => passes(withBuy({ line: "L9" })), "REFERENCE", /L9/);
  const plan = goodPlan();
  plan.skips = [{ target: "L9", why: "没有。" }];
  refused(() => passes(plan), "REFERENCE", /L9/);
  plan.skips = [{ target: "sz000796", why: "太高了。" }];
  assert.equal(passes(plan).skips[0].target, "sz000796");
});

test("every buy needs modes, a 跌到就卖 and a 最多拿几天, and reasons that point at the evidence", () => {
  const plan = goodPlan();
  delete plan.buys[0].modes;
  refused(() => passes(plan), "SCHEMA", /modes/);
  refused(() => passes(withBuy({ modes: [] })), "SCHEMA", /modes/);
  refused(() => passes(withBuy({ modes: ["未知"] })), "SCHEMA", /未知/);
  assert.deepEqual(passes(withBuy({ modes: ["修复", "回踩"] })).buys[0].modes, ["修复", "回踩"]);
  refused(() => passes(withBuy({ exits: [{ kind: "noSeal" }, { kind: "stop", pct: 5 }] })), "SCHEMA", /最多拿几天/);
  refused(() => passes(withBuy({ exits: [{ kind: "noSeal" }, { kind: "days", n: 3 }] })), "SCHEMA", /跌到就卖/);
  refused(() => passes(withBuy({ exits: [{ kind: "stop", pct: 5, extra: 1 }, { kind: "days", n: 3 }] })), "SCHEMA", /extra/);
  refused(() => passes(withBuy({ exits: "照旧" })), "SCHEMA");
  refused(() => passes(withBuy({ why: [{ text: "看线。", refs: ["L9"] }] })), "REFERENCE", /L9/);
  refused(() => passes(withBuy({ why: [{ text: "看线。", refs: [] }] })), "SCHEMA");
  refused(() => passes(withBuy({ why: [] })), "SCHEMA");
  const four = Array.from({ length: 4 }, () => ({ text: "看线。", refs: ["L1"] }));
  refused(() => passes(withBuy({ why: four })), "SCHEMA");
  refused(() => passes(withBuy({ why: [{ text: "长".repeat(61), refs: ["L1"] }] })), "SCHEMA");
  assert.equal(passes(withBuy({ why: [{ text: "新闻。", refs: ["N1", "R1", "M1", "A-1"] }] })).buys[0].why[0].refs.length, 4);
});

test("the rounds: no auction methods after the auction, no 开盘买 and no 到点卖 before 13:00 at midday", () => {
  const at = (time) => [{ kind: "at", time }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  const auction = { round: "auction", bookIds };
  const midday = { round: "midday", bookIds };
  // at midday the good plan's 10:30 window is over: these holds go with an afternoon 打板
  const afternoon = (plan) => { plan.buys[0].params = {}; return plan; };
  refused(() => passes(withBuy({ method: "排板", params: {} }), evidenceFor(), auction), "RULE", /竞价后/, /排板/);
  refused(() => passes(withBuy({ method: "竞价买", params: { max: 5 } }), evidenceFor(), auction), "RULE", /竞价买/);
  assert.equal(passes(withBuy({ method: "开盘买", params: { max: 8 } }), evidenceFor(), auction).buys[0].method, "开盘买");
  refused(() => passes(withBuy({ method: "开盘买", params: { max: 8 } }), evidenceFor(), midday), "RULE", /午间/, /开盘买/);
  refused(() => passes(withBuy({ method: "排板", params: {} }), evidenceFor(), midday), "RULE", /排板/);
  refused(() => passes(afternoon(withHold({ exits: at("11:00") })), evidenceFor(), midday), "RULE", /13:00/);
  assert.deepEqual(passes(afternoon(withHold({ exits: at("13:30") })), evidenceFor(), midday).holds[0].exits[0], { kind: "at", time: "13:30" });
  assert.equal(passes(withHold({ exits: at("09:30") }), evidenceFor(), { round: "pre", bookIds }).holds.length, 1);
  const open = [{ kind: "open" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  const sellInAuction = [{ kind: "auction", when: [{ kind: "openChange", max: -3 }] }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  refused(() => passes(withHold({ exits: open }), evidenceFor(), auction), "RULE", /开盘卖/);
  refused(() => passes(afternoon(withHold({ exits: sellInAuction })), evidenceFor(), midday), "RULE", /竞价卖/);
  // a buy's exits start the next trading day: any round may write them
  const tomorrow = [{ kind: "open" }, { kind: "at", time: "10:00" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  assert.equal(passes(withBuy({ exits: tomorrow, params: {} }), evidenceFor(), midday).buys[0].exits.length, 4);
  assert.equal(passes(withBuy({ exits: sellInAuction }), evidenceFor(), auction).buys[0].exits.length, 3);
  assert.throws(() => passes(goodPlan(), evidenceFor(), { round: "night", bookIds }), TypeError);
  // the midday version takes effect at 13:00: a window over by then is refused
  refused(() => passes(goodPlan(), evidenceFor(), midday), "RULE", /13:00/, /10:30/);
  refused(() => passes(withBuy({ method: "低吸", params: { prevPct: -3, windowStart: "10:00", windowEnd: "13:00" } }), evidenceFor(), midday), "RULE", /13:00/);
  assert.equal(passes(withBuy({ params: {} }), evidenceFor(), midday).buys.length, 1);
  assert.equal(passes(withBuy({ params: { windowEnd: "13:30" } }), evidenceFor(), midday).buys.length, 1);
  assert.equal(passes(withBuy({ method: "低吸", params: { prevPct: -3, windowStart: "10:00", windowEnd: "13:01" } }), evidenceFor(), midday).buys.length, 1);
});

test("auctionOn false refuses the four auction ways", () => {
  const off = { round: "close", auctionOn: false, bookIds };
  const open = [{ kind: "open" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  const sellInAuction = [{ kind: "auction", when: [{ kind: "openChange", max: -3 }] }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  refused(() => passes(withBuy({ method: "排板", params: {} }), evidenceFor(), off), "RULE", /排板/);
  refused(() => passes(withBuy({ method: "竞价买", params: { max: 5 } }), evidenceFor(), off), "RULE", /竞价买/);
  refused(() => passes(withHold({ exits: open }), evidenceFor(), off), "RULE", /开盘卖/);
  refused(() => passes(withHold({ exits: sellInAuction }), evidenceFor(), off), "RULE", /竞价卖/);
  refused(() => passes(withBuy({ exits: open }), evidenceFor(), off), "RULE", /开盘卖/);
  assert.equal(passes(goodPlan(), evidenceFor(), off).buys[0].method, "打板");
  assert.equal(passes(withBuy({ method: "开盘买", params: { max: 8 } }), evidenceFor(), off).buys[0].method, "开盘买");
});

test("the auction ways of buying may use only auction conditions", () => {
  refused(() => passes(withBuy({ method: "排板", params: {}, require: [{ kind: "sealedNow" }] })), "RULE", /竞价条件/);
  refused(() => passes(withBuy({ method: "竞价买", params: { max: 5 }, voidIf: [{ kind: "changeNow", max: -2 }] })), "RULE", /竞价条件/);
  refused(() => passes(withBuy({ method: "开盘买", params: { max: 8 }, require: [{ kind: "brokeToday", symbol: "sh600376" }] })), "RULE", /竞价条件/);
  assert.equal(passes(withBuy({ method: "排板", params: {}, require: [{ kind: "auctionSeal", minWan: 8000 }] })).buys[0].require.length, 1);
  const mixed = [{ kind: "oneWord", symbol: "sh600376", is: false }, { kind: "brokeToday", symbol: "sh600376" }];
  assert.equal(passes(withBuy({ require: mixed })).buys[0].require.length, 2);
});

test("conditions are one of the seven, with good numbers", () => {
  refused(() => passes(withBuy({ require: [{ kind: "volume" }] })), "SCHEMA", /sealedNow/);
  refused(() => passes(withBuy({ require: [{ kind: "openChange" }] })), "SCHEMA");
  refused(() => passes(withBuy({ require: [{ kind: "auctionAmount", minWan: 0 }] })), "SCHEMA");
  refused(() => passes(withBuy({ require: [{ kind: "oneWord" }] })), "SCHEMA");
  refused(() => passes(withBuy({ require: [{ kind: "sealedNow", is: true }] })), "SCHEMA", /is/);
});

test("空仓 means no buys", () => {
  const plan = goodPlan();
  plan.stance = { act: "空仓", why: "退潮了，不出手。" };
  refused(() => passes(plan), "RULE", /空仓/);
  plan.buys = [];
  assert.deepEqual(passes(plan).buys, []);
  refused(() => passes({ ...plan, stance: { act: "观望", why: "看看。" } }), "SCHEMA", /空仓/);
});

test("at most 5 buys, 8 skips, 3 conditions each", () => {
  const plan = goodPlan();
  const base = plan.buys[0];
  plan.buys = [
    { ...base, id: "b1" },
    { ...base, id: "b2", method: "低吸", params: { prevPct: -3, windowStart: "10:00", windowEnd: "14:00" } },
    { ...base, id: "b3", method: "开盘买", params: { max: 8 } },
    { ...base, id: "b4", method: "排板", params: {} },
    { ...base, id: "b5", method: "竞价买", params: { max: 5 } },
  ];
  assert.equal(passes(plan).buys.length, 5);
  plan.buys.push({ ...base, id: "b6" });
  refused(() => passes(plan), "SCHEMA", /5/);
  const skips = goodPlan();
  skips.skips = Array.from({ length: 8 }, () => ({ target: "L2", why: "不做。" }));
  assert.equal(passes(skips).skips.length, 8);
  skips.skips.push({ target: "L2", why: "不做。" });
  refused(() => passes(skips), "SCHEMA", /8/);
  const sealed = { kind: "brokeToday", symbol: "sh600376" };
  assert.equal(passes(withBuy({ require: [sealed, sealed, sealed] })).buys[0].require.length, 3);
  refused(() => passes(withBuy({ require: [sealed, sealed, sealed, sealed] })), "SCHEMA", /3/);
  refused(() => passes(withBuy({ voidIf: [sealed, sealed, sealed, sealed] })), "SCHEMA", /3/);
});

test("one buy of a stock by one method; ids are b and a number, once each", () => {
  const plan = goodPlan();
  plan.buys.push({ ...plan.buys[0], id: "b2" });
  refused(() => passes(plan), "RULE", /凯撒旅业/);
  plan.buys[1] = { ...plan.buys[0] };
  refused(() => passes(plan), "SCHEMA", /b1/);
  refused(() => passes(withBuy({ id: "x" })), "SCHEMA");
});

test("the owner's identity is used or the difference is said", () => {
  refused(() => passes(withBuy({ identity: "补涨龙" })), "RULE", /总龙/);
  const differs = passes(withBuy({ identity: "补涨龙", ownerDiffers: "今天被人卡位，只算补涨。" }));
  assert.equal(differs.buys[0].ownerDiffers, "今天被人卡位，只算补涨。");
  assert.equal(passes(withBuy({ identity: "总龙" })).buys[0].identity, "总龙");
  refused(() => passes(withBuy({ identity: "老妖" })), "SCHEMA", /老妖/);
  // the owner's text is matched by the identity it starts with; defaults and free text are not the owner's
  const owned = (owner) => evidenceFor({
    lines: [{ id: "L1", name: "旅游", members: [{ id: "L1-1", symbol: "sz000796", name: "凯撒旅业", identities: { owner, model: null, rule: null } }] },
      { id: "L2", name: "地产", members: [] }],
  });
  assert.equal(passes(withBuy({ identity: "前龙头" }), owned("前龙头，被卡位")).buys.length, 1);
  refused(() => passes(withBuy({ identity: "龙头" }), owned("前龙头，被卡位")), "RULE", /前龙头，被卡位/);
  // the identity word may sit anywhere in the owner's text; the first one counts
  refused(() => passes(withBuy({ identity: "跟风" }), owned("12-16 起总龙")), "RULE", /12-16 起总龙/);
  assert.equal(passes(withBuy({ identity: "总龙" }), owned("12-16 起总龙")).buys.length, 1);
  assert.equal(passes(withBuy({ identity: "卡位" }), owned("今天卡位，原来的总龙断了")).buys.length, 1);
  refused(() => passes(withBuy({ identity: "总龙" }), owned("今天卡位，原来的总龙断了")), "RULE", /卡位/);
  // defaults and text with no identity word are not the owner's
  for (const free of ["同题材观察", "同题材 / 行业观察", "领涨", "龙头", "12-15 首板，09:42 封", "中军", "", null]) {
    assert.equal(passes(withBuy({ identity: "跟风" }), owned(free)).buys.length, 1, String(free));
  }
});

test("held without a resting buy is refused; voided by the owner today is refused", () => {
  const shoukai = { symbol: "sh600376", line: "L2", identity: "跟风" };
  refused(() => passes(withBuy(shoukai)), "RULE", /首开股份/, /拿着/);
  const resting = evidenceFor();
  resting.account.orders = [{ id: "o1", side: "buy", symbol: "sh600376", status: "挂着", origin: "buy.p-20261218.v1-b1" }];
  assert.equal(passes(withBuy(shoukai), resting).buys[0].name, "首开股份");
  const done = evidenceFor();
  done.account.orders = [{ id: "o1", side: "buy", symbol: "sh600376", status: "已成交", origin: "buy.p-20261218.v1-b1" }];
  refused(() => passes(withBuy(shoukai), done), "RULE", /拿着/);
  refused(() => passes(goodPlan(), evidenceFor({ ownerVoided: ["sz000796"] })), "RULE", /作废/);
});

test("a hold is for a stock held now, once each", () => {
  refused(() => passes(withHold({ symbol: "sz000796" })), "RULE", /凯撒旅业/, /没拿着/);
  const plan = goodPlan();
  plan.holds.push({ ...plan.holds[0] });
  refused(() => passes(plan), "RULE", /首开股份/);
  const exits = [{ kind: "take", pct: 8 }, { kind: "stop", priceCents: 350 }, { kind: "days", n: 2 }];
  assert.deepEqual(passes(withHold({ exits })).holds[0].exits, exits);
  refused(() => passes(withHold({ exits: [{ kind: "take", pct: 8 }] })), "SCHEMA");
  refused(() => passes(withHold({ exits: "不变" })), "SCHEMA", /照旧/);
});

test("a paragraph cited must be in the book; no links or angle brackets anywhere", () => {
  refused(() => passes(withBuy({ why: [{ text: "书上说 P0999 要打最强。", refs: ["L1-1"] }] })), "REFERENCE", /P0999/);
  refused(() => passes(withBuy({ why: [{ text: "书上说的。", refs: ["P0999"] }] })), "REFERENCE", /P0999/);
  assert.equal(passes(withBuy({ why: [{ text: "书上 P0480 说打最强。", refs: ["P0480"] }] })).buys.length, 1);
  // in the book, though not in the evidence's paragraphs
  assert.equal(passes(withBuy({ why: [{ text: "书上说的。", refs: ["P0700"] }] })).buys.length, 1);
  const plan = goodPlan();
  plan.skips[0].why = "看 P0999。";
  refused(() => passes(plan), "REFERENCE", /P0999/);
  refused(() => passes(withBuy({ why: [{ text: "见 http://x", refs: ["L1-1"] }] })), "TEXT");
  refused(() => passes(withHold({ why: "拿着 <b>" })), "TEXT");
});

test("the format example is refused when copied as it is", () => {
  const evidence = evidenceFor();
  const example = buildPlanExample(evidence, "close");
  assert.equal(example.buys[0].symbol, "sz000796");
  assert.equal(example.buys[0].method, "打板");
  refused(() => passes(example, evidence), "TEXT", /示例/);
  refused(() => passes(JSON.stringify(example), evidence), "TEXT");
  // the example is otherwise a good plan: with its own words it passes
  const own = JSON.parse(JSON.stringify(example).replaceAll(EXAMPLE_TEXT, "我自己的话。"));
  assert.equal(passes(own, evidence).buys[0].name, "凯撒旅业");
  // the midday example's window is after 13:00, and it is otherwise good at midday
  const middayExample = buildPlanExample(evidence, "midday");
  assert.ok(middayExample.buys[0].params.windowEnd > "13:00");
  const ownMidday = JSON.parse(JSON.stringify(middayExample).replaceAll(EXAMPLE_TEXT, "我自己的话。"));
  assert.equal(passes(ownMidday, evidence, { round: "midday", bookIds }).buys.length, 1);
  // nothing to buy: the example says 空仓
  const none = buildPlanExample(evidenceFor({ ownerVoided: ["sz000796"] }), "midday");
  assert.equal(none.stance.act, "空仓");
  assert.deepEqual(none.buys, []);
});

test("toIntent turns a buy into stage 1's intent", () => {
  const plan = passes(goodPlan());
  assert.deepEqual(toIntent(plan, plan.buys[0], { date: "2026-12-21", version: 2, entryId: "v2-b1" }), {
    origin: "buy.p-20261221.v2-b1",
    plan: { planId: "p-20261221", version: 2, entryId: "v2-b1" },
    symbol: "sz000796", name: "凯撒旅业", method: "打板", fraction: 3, modes: ["修复"],
    params: { windowEnd: "10:30:00", firstSealOnly: true },
  });
  assert.throws(() => toIntent(plan, plan.buys[0], { date: "2026-12-21", version: 2, entryId: "v1-b1" }), TypeError);
  assert.throws(() => toIntent(plan, plan.buys[0], { date: "2026-12-21", version: 2, entryId: "b1" }), TypeError);
  assert.throws(() => toIntent({ buys: [] }, plan.buys[0], { date: "2026-12-21", version: 2, entryId: "v2-b1" }), TypeError);
  const ids = { date: "2026-12-21", version: 1, entryId: "v1-b1" };
  const intentOf = (patch) => {
    const checked = passes(withBuy(patch));
    return toIntent(checked, checked.buys[0], ids);
  };
  assert.deepEqual(intentOf({ method: "排板", params: {} }).params, { until: "14:50:00" });
  assert.deepEqual(intentOf({ method: "排板", params: { until: "09:30", minSealWan: 5000 } }).params, { until: "09:30:00", minSealWan: 5000 });
  const auctionBuy = { method: "竞价买", params: { min: -2, max: 5, minAmountWan: 3000 } };
  assert.deepEqual(intentOf(auctionBuy).params, { markupPct: 2, until: "14:50:00" });
  assert.deepEqual(intentOf({ method: "开盘买", params: { max: 8 } }).params, { chasePct: 1 });
  assert.deepEqual(intentOf({ method: "打板", params: { windowStart: "13:00", windowEnd: "14:00", firstSealOnly: false, minSealWan: 8000 } }).params,
    { windowStart: "13:00:00", windowEnd: "14:00:00", firstSealOnly: false, minSealWan: 8000 });
  assert.deepEqual(intentOf({ method: "打板", params: {} }).params, { windowEnd: "14:50:00", firstSealOnly: true });
  assert.deepEqual(intentOf({ method: "低吸", params: { prevPct: -3, windowStart: "10:00", windowEnd: "14:00" } }).params,
    { prevPct: -3, windowStart: "10:00:00", windowEnd: "14:00:00" });
  assert.deepEqual(intentOf({ method: "低吸", params: { priceCents: 330, windowStart: "10:00", windowEnd: "14:00" } }).params,
    { priceCents: 330, windowStart: "10:00:00", windowEnd: "14:00:00" });
});

test("ownConditions: the entry's own auction range and amount", () => {
  const buyOf = (patch) => passes(withBuy(patch)).buys[0];
  assert.deepEqual(ownConditions(buyOf({ method: "竞价买", params: { min: -2, max: 5, minAmountWan: 3000 } })), [
    { kind: "openChange", symbol: "sz000796", min: -2, max: 5 },
    { kind: "auctionAmount", symbol: "sz000796", minWan: 3000 },
  ]);
  assert.deepEqual(ownConditions(buyOf({ method: "竞价买", params: { min: 1 } })), [{ kind: "openChange", symbol: "sz000796", min: 1 }]);
  assert.deepEqual(ownConditions(buyOf({ method: "开盘买", params: { min: -3, max: 8, chasePct: 2 } })), [
    { kind: "openChange", symbol: "sz000796", min: -3, max: 8 },
  ]);
  assert.deepEqual(ownConditions(buyOf({ method: "打板", params: {} })), []);
  assert.deepEqual(ownConditions(buyOf({ method: "排板", params: {} })), []);
});

test("exits say what is wrong in plain words before stage 1's check", () => {
  const exitsWith = (rule) => withHold({ exits: [rule, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }] });
  refused(() => passes(exitsWith({ kind: "auction", when: [{ kind: "sealedNow" }] })), "SCHEMA", /竞价卖只能用竞价条件/, /sealedNow/);
  refused(() => passes(exitsWith({ kind: "auction", when: [{ kind: "oneWord", symbol: "首开股份", is: true }] })), "SCHEMA", /要写代码/, /首开股份/);
  refused(() => passes(exitsWith({ kind: "auction", when: [] })), "SCHEMA", /when/);
  refused(() => passes(exitsWith({ kind: "at", time: "11:45" })), "SCHEMA", /到点卖/, /连续竞价/);
  refused(() => passes(exitsWith({ kind: "take", priceCents: 4.1 })), "SCHEMA", /priceCents/, /正整数/);
  refused(() => passes(exitsWith({ kind: "take", pct: 8, priceCents: 410 })), "SCHEMA", /只写一个/);
  refused(() => passes(withHold({ exits: [{ kind: "stop", pct: 100 }, { kind: "days", n: 3 }] })), "SCHEMA", /pct/);
  refused(() => passes(withHold({ exits: [{ kind: "stop", pct: 5 }, { kind: "days", n: 0 }] })), "SCHEMA", /n/);
  refused(() => passes(exitsWith({ kind: "break", waitMin: -1 })), "SCHEMA", /waitMin/);
});

test("a list left out is empty; a list written as null is refused", () => {
  const plan = goodPlan();
  delete plan.skips;
  delete plan.buys[0].require;
  const checked = passes(plan);
  assert.deepEqual(checked.skips, []);
  assert.deepEqual(checked.buys[0].require, []);
  for (const key of ["buys", "holds", "skips"]) refused(() => passes({ ...goodPlan(), [key]: null }), "SCHEMA", new RegExp(key));
  refused(() => passes(withBuy({ require: null })), "SCHEMA", /require/);
  refused(() => passes(withBuy({ voidIf: null })), "SCHEMA", /voidIf/);
});

test("the rules text tells a midday version its windowEnd must be after 13:00", () => {
  assert.match(PLAN_HINT, /午间那一版 13:00 才生效，打板、低吸写了 windowEnd 就要晚于 13:00/);
});

test("an owner's identity said not to be it is no identity", () => {
  const owned = (owner) => ownerIdentityOf({ lines: [{ id: "L1", members: [{ symbol: "sz000796", identities: { owner } }] }] }, { symbol: "sz000796", line: "L1" });
  for (const text of ["非龙头", "不是总龙", "不是龙头", "不卡位", "非前龙头"]) assert.equal(owned(text), null, text);
  assert.equal(owned("原龙头"), "龙头", "a former leader keeps the word");
  assert.equal(owned("不是龙头，是跟风"), "跟风");
  assert.equal(owned("前龙头"), "前龙头");
  assert.equal(owned("卡位"), "卡位");
});

test("a buy of a stock the owner wrote down as 前排，被卡位 needs no ownerDiffers: that names no identity", () => {
  const withOwner = (owner) => evidenceFor({ lines: [
    { id: "L1", name: "旅游", members: [{ id: "L1-1", symbol: "sz000796", name: "凯撒旅业", boards: 3, identities: { owner, model: null, rule: null } }] },
    evidenceFor().lines[1],
  ] });
  const plan = withBuy({ identity: "跟风" });
  assert.equal(passes(plan, withOwner("前排，被卡位")).buys[0].ownerDiffers, null);
  refused(() => passes(plan, withOwner("卡位")), "RULE", /所有者定的身份是“卡位”/);
});

test("被卡位 is not the identity 卡位: the stock was overtaken; 被 negates nothing else", () => {
  const owned = (owner) => ownerIdentityOf({ lines: [{ id: "L1", members: [{ symbol: "sz000796", identities: { owner } }] }] }, { symbol: "sz000796", line: "L1" });
  assert.equal(owned("前排，被卡位"), null);
  assert.equal(owned("被卡位"), null);
  assert.equal(owned("前龙头，被卡位"), "前龙头");
  assert.equal(owned("被卡位，现在是跟风"), "跟风", "a later word is still the identity");
  assert.equal(owned("被淘汰"), "淘汰");
  assert.equal(owned("卡位"), "卡位");
  assert.equal(owned("卡位龙头，换手"), "卡位");
  assert.equal(ownerIdentityIn("前排，被卡位"), null);
  assert.equal(ownerIdentityIn("前龙头，被卡位"), "前龙头");
});

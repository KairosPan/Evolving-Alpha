import test from "node:test";
import assert from "node:assert/strict";
import { limitPercent, limitUpCents, streakText } from "../streak.mjs";

const run = (...closes) => closes.map((close, i) => ({ date: `2026-11-${String(i + 10).padStart(2, "0")}`, close }));
const who = { symbol: "sz002242", name: "示例" };

test("limit price rounds like the exchange", () => {
  assert.equal(limitUpCents(9.05, 10), 996);
  assert.equal(limitUpCents(11.98, 10), 1318);
  assert.equal(limitUpCents(13.31, 10), 1464);
  assert.equal(limitUpCents(50, 20), 6000);
});

test("limit size depends on the board only, ST or not", () => {
  assert.equal(limitPercent("sz002242", "九阳股份"), 10);
  assert.equal(limitPercent("sh688836", "宇树科技"), 20);
  assert.equal(limitPercent("sz300750", "宁德时代"), 20);
  assert.equal(limitPercent("sz002242", "*ST九阳"), 10);
  assert.equal(limitPercent("sz300001"), 20);
  assert.equal(limitPercent("sh688001"), 20);
  assert.equal(limitPercent("sz300001", "ST示例"), 20);
  assert.equal(limitPercent("sh688001", "*ST示例"), 20);
});

test("a main-board ST stock limits at 10%, not 5%", () => {
  const st = { symbol: "sz002242", name: "*ST九阳" };
  assert.equal(streakText(run(10, 11, 12.1, 13.31), st), "3 连板");
  assert.equal(streakText(run(10, 10.5, 11.03, 11.58), st), "");   // +5% a day is no longer a limit-up
});

test("streak wording", () => {
  assert.equal(streakText(run(9.5, 10, 11, 12.1, 13.31, 14.64), who), "4 连板");
  assert.equal(streakText(run(9.9, 10, 11), who), "首板");
  assert.equal(streakText(run(9.5, 10, 11, 12.1, 13.31, 14.64, 15.09), who), "4 连板后开板");
  assert.equal(streakText(run(9.5, 10, 11, 12.1, 13.31, 12.7), who), "3 连板后断板");
  assert.equal(streakText(run(10, 10.2, 10.1), who), "");
  assert.equal(streakText(run(10, 11, 10.9), who), "");          // 只有一板，不写
  assert.equal(streakText(run(10), who), "");
  assert.equal(streakText(run(9.5, 10, 10.99), who), "首板");     // 差 1 分钱算涨停
});

test("unusable input gives empty wording, and bars are taken in the order given", () => {
  const base = run(9.5, 10, 11, 12.1);
  assert.equal(streakText(base, who), "2 连板");
  const withBar = (bar) => [base[0], bar, ...base.slice(2)];

  assert.equal(streakText(undefined, who), "");
  assert.equal(streakText({ length: 4, 0: base[0], 1: base[1], 2: base[2], 3: base[3] }, who), "");
  assert.equal(streakText([], who), "");
  for (const close of [0, -10, NaN, Infinity, "10", null, undefined]) {
    assert.equal(streakText(withBar({ date: "2026-11-11", close }), who), "", `close ${String(close)}`);
  }
  assert.equal(streakText(withBar(null), who), "");
  assert.equal(streakText(withBar(10), who), "");
  const holed = [...base];
  delete holed[1];
  assert.equal(streakText(holed, who), "");

  assert.equal(streakText(base), "");
  assert.equal(streakText(base, null), "");
  assert.equal(streakText(base, { name: "示例" }), "");
  assert.equal(streakText(base, { symbol: "", name: "示例" }), "");
  assert.equal(streakText(base, { symbol: "sz002242" }), "2 连板");   // name is not needed

  assert.equal(streakText([...run(9.5, 10, 11, 12.1, 13.31, 14.64)].reverse(), who), "");
  const repeated = run(10, 11);
  assert.equal(streakText([...repeated, repeated[1]], who), "");
});

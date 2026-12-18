import test from "node:test";
import assert from "node:assert/strict";
import { replayDay } from "../scripts/replay-lines.mjs";
import { foldLedger } from "../line-ledger.mjs";

const row = (code, name, reason, highDays = "首板", first = "1797218990") => ({
  code, name, reason_type: reason, high_days: highDays, change_rate: 10, open_num: 0,
  first_limit_up_time: first, last_limit_up_time: first, limit_up_type: "换手板",
});
const payload = (info) => ({ status_code: 0, data: { page: { limit: 200, total: info.length, count: 1, page: 1 }, info } });

test("a day of three stocks: tags counted, a candidate group per tag, the leader named", () => {
  const day = payload([
    row("600797", "浙大网新", "算力+华为昇腾", "3天3板"),
    row("000409", "云鼎科技", "算力+智能矿山", "2天2板"),
    row("600126", "杭钢股份", "浙江国资"),
  ]);
  const out = replayDay(day, foldLedger([]));
  assert.equal(out.basis, "reason");
  assert.equal(out.total, 3);
  assert.deepEqual(out.topTags[0], ["算力", 2]);
  const compute = out.groups.find((g) => g.name === "算力");
  assert.deepEqual(compute, { name: "算力", candidate: true, nameable: false, limitUpCount: 2, leader: "浙大网新" });
  assert.ok(out.groups.every((g) => g.candidate));
  assert.equal(out.groups.length, 4);
});

test("an empty pool does not throw", () => {
  const out = replayDay(payload([]), foldLedger([]));
  assert.equal(out.total, 0);
  assert.deepEqual(out.topTags, []);
  assert.deepEqual(out.groups, []);
});

test("a pool without reasons is grouped by industry, for show", () => {
  const out = replayDay(payload([row("600797", "浙大网新", "")]), foldLedger([]));
  assert.equal(out.basis, "industry");
  assert.deepEqual(out.topTags, []);
});

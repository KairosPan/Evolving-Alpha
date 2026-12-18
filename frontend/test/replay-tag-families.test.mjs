import test from "node:test";
import assert from "node:assert/strict";
import { stateAsOf, replayDay, stubCase, compareWith, daysOf, formatReport } from "../scripts/replay-tag-families.mjs";
import * as groups from "../line-groups.mjs";
import * as stages from "../line-stages.mjs";

// 12-17 and 12-18 cut down, with the line the model made for 海南自贸港 at 13:03 on 12-18.
const DAYS = new Map([
  ["2026-12-17", { reasons: true, up: {
    sz300638: { n: "广和通", s: 1, r: "端侧AI+机器人+AI基金备案" }, sz002881: { n: "美格智能", s: 1, r: "端侧AI+人形机器人+高算力模组" },
    sz002045: { n: "国光电器", s: 1, r: "AI眼镜+端侧AI+股权激励" }, sz002888: { n: "惠威科技", s: 1, r: "智能音箱+华为HiPlay+星闪" },
    sz002660: { n: "茂硕电源", s: 1, r: "机器人电源+LED驱动电源+消费电子+济南国资" },
  } }],
  ["2026-12-18", { reasons: true, up: {
    sz000955: { n: "欣龙控股", s: 1, r: "海南自贸港+非织造材料" }, sz002693: { n: "双成药业", s: 1, r: "海南自贸区+药品出海" },
    sz300086: { n: "康芝药业", s: 1, r: "儿童药+海南自贸港" }, sz000572: { n: "海马汽车", s: 1, r: "海南自贸港+氢能汽车" },
    sz002320: { n: "海峡股份", s: 1, r: "海南自贸区+客滚运输" }, sz000796: { n: "凯撒旅业", s: 1, r: "海南自贸港+海洋文旅" },
    sz002163: { n: "海南发展", s: 1, r: "海南自贸港+国企改革" }, sh603069: { n: "海汽集团", s: 1, r: "海南国资+免税重组" },
  } }],
]);
const LEDGER = [
  { v: 1, id: "r1", at: "2026-12-18T05:03:35.552Z", by: "model", run: "x", why: "", evidence: [], kind: "line.create", line: { id: "hn", name: "海南自贸港", catalyst: "", events: [], links: [], pending: false } },
  { v: 1, id: "r2", at: "2026-12-18T05:03:35.552Z", by: "model", run: "x", why: "", evidence: [], kind: "tag.bind", tag: "海南自贸港", lineId: "hn", lineName: "海南自贸港", before: { lineId: null, lineName: null, generic: false } },
];

test("a day is read with the ledger as it stood at 09:00 Beijing", () => {
  assert.equal(stateAsOf(LEDGER, "2026-12-18").tags.size, 0);
  assert.equal(stateAsOf(LEDGER, "2026-12-19").tags.size, 1);
  assert.equal(stateAsOf(LEDGER, "2026-12-18", "now").tags.size, 1);
});

test("12-18: the family is found (自贸港 alone was already five at the close), more evidence, the lines the same", () => {
  const row = replayDay({ records: DAYS, ledger: LEDGER, date: "2026-12-18" });
  assert.deepEqual(row.found.map((f) => [f.tags, f.limitUps, f.close, f.intraday]), [[["海南自贸港", "海南自贸区"], 7, false, false]]);
  assert.deepEqual(row.handed.before, ["海南自贸港"]);
  assert.deepEqual(row.handed.after, ["海南自贸港"]);
  assert.ok(row.evidence.after > row.evidence.before);
  assert.equal(row.same, true);
});

test("the two cases with a stub answer", () => {
  const hainan = stubCase({ records: DAYS, ledger: LEDGER, date: "2026-12-18", tag: "海南自贸港", bind: ["海南自贸港", "海南自贸区", "海南国资"] });
  assert.deepEqual(hainan.tags, ["海南自贸港", "海南自贸区"]);
  assert.equal(hainan.limitUps, 7);
  assert.deepEqual(hainan.neighbors, [{ tag: "海南国资", names: ["海汽集团"] }]);
  assert.deepEqual(hainan.binds, ["海南自贸港", "海南自贸区", "海南国资"]);
  const edge = stubCase({ records: DAYS, ledger: LEDGER, date: "2026-12-17", tag: "端侧AI", bind: ["端侧AI", "AI眼镜", "智能音箱", "消费电子"] });
  assert.deepEqual(edge.others.map((o) => o.tag).sort(), ["AI眼镜", "智能音箱", "消费电子"].sort());
  assert.deepEqual(edge.binds, ["端侧AI", "AI眼镜", "智能音箱", "消费电子"]);
  assert.equal(edge.refused, null);
});

test("compared with itself nothing differs, and the report says so", () => {
  const dates = daysOf(DAYS, "2026-12-17", "2026-12-18");
  assert.deepEqual(compareWith({ groups, stages }, { records: DAYS, ledger: LEDGER, dates }), []);
  const rows = dates.map((date) => replayDay({ records: DAYS, ledger: LEDGER, date }));
  const text = formatReport({ rows, cases: [], differs: [], sources: ["a"] });
  assert.match(text, /一模一样/);
  assert.match(text, /合成的组一共（不管够不够门槛）：1 个；不同的组：海南自贸港\+海南自贸区/);
});

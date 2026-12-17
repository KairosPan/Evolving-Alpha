import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { replayNewWords } from "../scripts/replay-new-words.mjs";
import { kplDayOf } from "../kpl-reasons.mjs";
import { previousTradingDates } from "../market-calendar.mjs";

// The few stocks of 12-08, 12-16 and 12-17 as the two sources gave them (cut
// from the 31 days kept on 12-17); every other day of the history is a filler
// day of one stock, so both sources have their 20 days.
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/new-words/${name}`, import.meta.url), "utf8"));
const kplRows = fixture("kpl-sample.json");
const thsDays = fixture("ths-sample.json");
const FILLER_KPL = [{ date: "", stock_code: "600999", stock_name: "填充", reason: "填充;AIoT SoC ETC BK7259 SSD AI眼镜 汽车芯片 存储 物理AI 数据安全 数据采集 AI医疗 动物疫苗" }];
const FILLER_THS = { up: { sh600999: { s: 1, f: 93000, n: "填充", r: "填充+物理AI+人形机器人+具身智能数据+锂电回收+算力调度+AI大模型+运营商AI+智能驾驶+汽车整车+摩托车+猫三联疫苗+非洲猪瘟疫苗+宠物经济+算力调度+政府补助" } }, totals: { up: 1 }, reasons: true };
const kplOf = (date) => kplDayOf(kplRows[date] ?? FILLER_KPL.map((row) => ({ ...row, date })), date);
const thsOf = (date) => thsDays[date] ?? FILLER_THS;

test("12-16: JEPA (with LeCun) from the three kpl reasons; no WA alone", () => {
  const out = replayNewWords({ dates: ["2026-12-16"], kplOf, thsOf }).get("2026-12-16");
  const jepa = out.words.find((entry) => entry.word === "JEPA");
  assert.ok(jepa, JSON.stringify(out.words.map((e) => e.word)));
  assert.ok(jepa.merged.includes("LeCun"));
  assert.deepEqual(jepa.holders.map((h) => h.name).sort(), ["千里科技", "天奇股份", "思特奇"].sort());
  assert.equal(jepa.ths, 0);
  for (const entry of out.words) assert.notEqual(entry.word, "WA");
});

test("12-17 after 12-16: JEPA is not new again, and is listed as reported before with today's counts", () => {
  const out = replayNewWords({ dates: ["2026-12-16", "2026-12-17"], kplOf, thsOf }).get("2026-12-17");
  assert.ok(!out.words.some((entry) => entry.word === "JEPA"));
  const earlier = out.earlier.find((item) => item.word === "JEPA");
  assert.equal(earlier.kpl, 3);
  assert.equal(earlier.ths, 2);
});

test("12-08: AEC-Q100 is one word, Q100 is none", () => {
  const out = replayNewWords({ dates: ["2026-12-08"], kplOf, thsOf }).get("2026-12-08");
  assert.ok(out.words.some((entry) => entry.word === "AEC-Q100"));
  assert.ok(!out.words.some((entry) => [entry.word, ...entry.merged].includes("Q100")));
});

test("Tonghuashun only: the kpl source is left out, and says so", () => {
  const out = replayNewWords({ dates: ["2026-12-17"], kplOf, thsOf, thsOnly: true }).get("2026-12-17");
  assert.equal(out.sources.kpl.used, false);
  assert.ok(out.words.some((entry) => entry.word === "JEPA"));
  assert.equal(previousTradingDates("2026-12-17", 20).length, 20);
});

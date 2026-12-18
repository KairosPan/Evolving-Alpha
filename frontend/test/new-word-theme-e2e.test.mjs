// 第三段的验收（稿子"验收·落成题材"，2026-12-18 所有者改成等到主线档）：12-16 的
// JEPA，从规则认出新词，经收盘那一轮（起名员是真的，模型换成照它的回答格式写死的桩、
// 过同一个校验）认成新线，当晚不建题材；12-17 这条线到了主线档才建；名单满时记
// "放不下"、页面点名可删的两个，删了一个以后下一次检查（线还在主线档）补建。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createLineService } from "../line-service.mjs";
import { createNamer } from "../line-model.mjs";
import { validateNaming } from "../line-naming.mjs";
import { kplDayOf } from "../kpl-reasons.mjs";
import { newWordsLine, newWordsView } from "../new-words.mjs";
import { replayNewWords } from "../scripts/replay-new-words.mjs";

const D = "2026-12-16";
const EVENING = "2026-12-16T12:30:00.000Z";
const fixture = async (name) => JSON.parse(await readFile(new URL(`./fixtures/new-words/${name}`, import.meta.url), "utf8"));
const FILLER_KPL = [{ date: "", stock_code: "600999", stock_name: "填充", reason: "填充;AIoT SoC ETC BK7259 SSD AI眼镜 汽车芯片 存储 物理AI 数据安全 数据采集 AI医疗 动物疫苗" }];
const FILLER_THS = { up: { sh600999: { s: 1, f: 93000, n: "填充", r: "填充+物理AI+人形机器人+具身智能数据+锂电回收+算力调度+AI大模型+运营商AI+智能驾驶+汽车整车+摩托车+猫三联疫苗+非洲猪瘟疫苗+宠物经济+算力调度+政府补助" } }, totals: { up: 1 }, reasons: true };

async function evening(t, seed) {
  const kplRows = await fixture("kpl-sample.json");
  const thsDays = await fixture("ths-sample.json");
  const kplOf = (date) => kplDayOf(kplRows[date] ?? FILLER_KPL.map((row) => ({ ...row, date })), date);
  const thsOf = (date) => thsDays[date] ?? FILLER_THS;
  const result = replayNewWords({ dates: [D], kplOf, thsOf }).get(D);
  const record = { v: 1, kind: "run", id: "run-1216", at: "2026-12-16T12:10:00.000Z", date: D, slot: "preclose", kplAt: "2026-12-16T12:10:00.000Z", result };
  const up = thsOf(D).up;
  const stocks = Object.entries(up).map(([symbol, e]) => ({ symbol, name: e.n, streak: e.s, firstSealTime: e.f, changePercent: 10, brokenCount: 0, industry: "x" }));
  const tags = new Map(Object.entries(up).map(([symbol, e]) => [symbol, e.r.split("+")]));

  const dir = await mkdtemp(join(tmpdir(), "new-word-e2e-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ dir });
  const themes = createThemesService({ store, seed });
  // The model's answer, as the closing round's contract has it: JEPA a new line pointing at a 开盘啦 reason; the rest too wide.
  const model = {
    ready: async () => ({ ok: true }),
    request: async ({ evidence }) => ({
      status: "done", run: "run-model-1216",
      output: validateNaming({ candidates: evidence.candidates.map((c) => (c.tag === "JEPA"
        ? { id: c.id, decision: "new", name: "JEPA·世界模型", catalyst: "据涨停原因说，杨立昆团队的联合嵌入预测架构（JEPA）受关注", events: [], tags: ["JEPA"], why: "以前没人提过的新题材", evidence: [c.id, c.newWord.reasons[0]] }
        : { id: c.id, decision: "generic", tags: [], why: "太泛", evidence: [] })), merges: [], renames: [] }, evidence),
    }),
  };
  let lines;
  let n = 0;
  const namer = createNamer({ model, lines: () => lines, newId: () => "jepa1" });
  lines = createLineService({
    store, themes, namer, reasons: { reasonsFor: async () => tags },
    now: () => new Date(EVENING), newId: () => `id${++n}`, inSession: () => false,
    newWordsOf: (date) => (date === D ? { record, earlier: [] } : null),
  });
  await lines.bootstrap();
  await lines.closeDay({ date: D, stocks, at: EVENING });
  await lines.settled();
  const context = () => ({ themes: themes.list(), state: lines.state(), origins: lines.wordOrigins(), handed: true, spare: lines.spareThemes(D) });
  // 12-17: the three that carried JEPA seal again, 千里科技 on its third board: the line is on the main tier.
  const nextDay = (hhmm) => {
    const pool = [["sh601777", "千里科技", 3, 93000], ["sz300608", "思特奇", 2, 93100], ["sz000856", "天奇股份", 2, 93500]]
      .map(([symbol, name, streak, firstSealTime]) => ({ symbol, name, streak, firstSealTime, changePercent: 10, brokenCount: 0, industry: "x" }));
    for (const stock of pool) tags.set(stock.symbol, ["JEPA世界模型", "AI应用"]);
    return lines.look({ date: "2026-12-17", stocks: pool, at: `2026-12-17T${hhmm}:00.000Z` });
  };
  return { lines, themes, record, context, nextDay };
}

const owner = (i) => ({ id: `t${i}`, name: `题材${i}`, description: "所有者的", index: null, cores: [{ symbol: `sh6010${String(i).padStart(2, "0")}`, name: `股${i}`, role: "龙头" }], followers: [], universeNote: "" });
const agent = (i) => ({ ...owner(i), id: `auto-2026121${i % 10}-0${i}`, description: `2026-12-1${i % 10} 盘中自动加的：x` });

test("12-16 JEPA: the model makes it a line, no theme that evening; 12-17 on the main tier it is a theme of three with its source and 没核实", async (t) => {
  const { themes, lines, record, context, nextDay } = await evening(t, Array.from({ length: 15 }, (_, i) => owner(i)));
  assert.ok(lines.state().lines.get("jepa1"), "the model's new line");
  assert.equal(themes.list().some((x) => x.id === "line-jepa1"), false, "no theme on the word's evening");
  const waiting = newWordsView(record, context()).items.find((x) => x.title.startsWith("JEPA"));
  assert.ok(waiting.lines.includes("去向：模型认成新线 JEPA·世界模型，还没到主线档，先不建题材"), waiting.lines.join("|"));
  assert.equal(newWordsLine(record, context()), "盘后新词：JEPA → 新线 JEPA·世界模型");

  await nextDay("02:00");
  const made = themes.list().find((x) => x.id === "line-jepa1");
  assert.ok(made, themes.list().map((x) => x.id).join(","));
  assert.equal(made.name, "JEPA·世界模型");
  assert.deepEqual(made.cores.map((m) => [m.name, m.role]), [["千里科技", "领涨"], ["思特奇", "领涨"], ["天奇股份", "领涨"]]);
  assert.deepEqual(made.followers, []);
  assert.ok(made.description.startsWith("2026-12-17 盘中自动加的："), made.description);
  assert.ok(made.description.includes("出处：12-16 的盘后新词，开盘啦口径的涨停原因里 3 家带“JEPA”（"), made.description);
  assert.ok(made.description.includes("同花顺口径 0 家"));
  assert.ok(made.description.endsWith("原因是别人写的，没核实。"));
  assert.deepEqual(made.reasonWords, ["JEPA"]);
  assert.equal(lines.state().themes.get("line-jepa1").owner, "agent");
  assert.equal(themes.list().length, 16);
  assert.equal(newWordsLine(record, context()), "盘后新词：JEPA → 新线 JEPA·世界模型，加了题材");
});

test("12-17 JEPA on the main tier with the list full: no room, said on the 复盘 tab and the market line with two to delete; deleting one makes it at the next look", async (t) => {
  const seed = [...Array.from({ length: 14 }, (_, i) => owner(i)), agent(14), agent(15)];
  const { themes, lines, record, context, nextDay } = await evening(t, seed);
  await nextDay("02:00");
  assert.equal(themes.list().some((x) => x.id === "line-jepa1"), false);
  assert.equal(themes.list().length, 16);
  const item = newWordsView(record, context()).items.find((x) => x.title.startsWith("JEPA"));
  assert.ok(item.lines.some((line) => line.includes("到了主线档；名单放不下（题材最多 16 个")), item.lines.join("|"));
  assert.deepEqual(item.spare.map((x) => x.themeId).sort(), [agent(14).id, agent(15).id].sort());
  assert.match(newWordsLine(record, context()), /^盘后新词：JEPA → 新线 JEPA·世界模型（放不下；可删 /);
  themes.remove(agent(15).id);
  await nextDay("02:03");
  const made = themes.list().find((x) => x.id === "line-jepa1");
  assert.deepEqual(made.cores.map((m) => m.name), ["千里科技", "思特奇", "天奇股份"]);
  assert.equal(newWordsLine(record, context()), "盘后新词：JEPA → 新线 JEPA·世界模型，加了题材");
});

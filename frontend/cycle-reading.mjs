// 周期理解: where today looks to sit in the book's emotion cycle (《轮回》
// 第二章), from the day's observed figures. Two steps, after the book's
// "赚钱效应/亏钱效应 + 连板高度" [P0020]: is today making or losing money, and
// has the highest board fallen below the last four days'. Pure; it reads only
// what it is given and never guesses a missing figure.
//
// The book gives few hard numbers. The lines it does not give are borrowed
// from the engine's state rules (STATE_RULES_V1) as they stand today, written
// out here so the workbench never loads the engine to read a page; a test
// checks they still match. Each signal says whether its line is borrowed.

export const CYCLE_LINES = Object.freeze({
  limitDown: 20, // 跌停满 20 家：亏钱效应 (engine retreat.limitDownMin)
  brokenRate: 0.4, // 炸板率满 40%：批量炸板 (engine retreat.brokenRateMin)
  ignition: 60, // 涨停满 60 家：大面积涨停 (engine ignition.limitUpMin)
  climax: 100, // 涨停满 100 家 (engine climax.limitUpMin)
  climaxHeight: 6, // 且最高 6 板以上：高潮 (engine climax.heightMin)
  high: 4, // 4 板以上算有高度 [P0209 一般都是3板4板; P0034 退潮结束：板高降至4B-]
  ladder: 5, // 5 板以上成梯队 [P0237]
});
const PAST_DAYS = 4;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const pct = (ratio) => `${Math.round(ratio * 100)}%`;
const signed = (value) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}%`;

/**
 * @param {object} obs the day's observation (cycle-service.mjs): limitUp
 * { count, maxHeight }, limitDown { count }, broken { rate }, yesterday
 * { avg }, history [{ date, maxHeight } | { date, missing: true }]; a figure
 * not obtained is null.
 * @returns {{ stage: string|null, effect: "赚钱"|"亏钱"|null, because: string,
 * signals: Array<{ id, text, met: boolean|null, ref, borrowed }>,
 * notes: string[], missing: string[] }}
 */
export function readCycle(obs) {
  const missing = [];
  const down = finite(obs?.limitDown?.count) ? obs.limitDown.count : null;
  const rate = finite(obs?.broken?.rate) ? obs.broken.rate : null;
  const avg = finite(obs?.yesterday?.avg) ? obs.yesterday.avg : null;
  const count = finite(obs?.limitUp?.count) ? obs.limitUp.count : null;
  const height = finite(obs?.limitUp?.maxHeight) ? obs.limitUp.maxHeight : null;

  const signals = [];
  const lossChecks = [
    { id: "down", value: down, name: "跌停家数", met: down === null ? null : down >= CYCLE_LINES.limitDown, ref: "P0259", borrowed: true,
      text: down === null ? "跌停家数没取到" : `跌停 ${down} 家，满 ${CYCLE_LINES.limitDown} 家算亏钱效应` },
    { id: "broken", value: rate, name: "炸板率", met: rate === null ? null : rate >= CYCLE_LINES.brokenRate, ref: "P0043", borrowed: true,
      text: rate === null ? "炸板率没取到" : `炸板率 ${pct(rate)}，满 ${pct(CYCLE_LINES.brokenRate)} 算批量炸板` },
    { id: "yesterday", value: avg, name: "昨日涨停今天的表现", met: avg === null ? null : avg <= 0, ref: "P0039", borrowed: false,
      text: avg === null ? "昨日涨停今天的表现没取到" : `昨日涨停今天平均 ${signed(avg)}，不红算亏钱效应` },
  ];
  for (const { id, text, met, ref, borrowed } of lossChecks) signals.push({ id, text, met, ref, borrowed });
  let effect;
  if (lossChecks.some((check) => check.met === true)) effect = "亏钱";
  else if (lossChecks.every((check) => check.met === false)) effect = "赚钱";
  else {
    effect = null;
    for (const check of lossChecks) if (check.met === null) missing.push(check.name);
  }

  // Has the highest board fallen below the last four days'?
  const past = (obs?.history ?? []).slice(0, PAST_DAYS);
  const known = past.filter((day) => finite(day?.maxHeight)).map((day) => day.maxHeight);
  const pastMax = known.length ? Math.max(...known) : null;
  let falling = null;
  if (height !== null && pastMax !== null && pastMax > height) falling = true;
  else if (height !== null && known.length === PAST_DAYS) falling = false;
  if (height === null) missing.push("今天的最高板");
  else if (falling === null) missing.push("前 4 天的最高板");
  signals.push({
    id: "height", met: falling, ref: "P0038", borrowed: false,
    text: height === null ? "今天的最高板没取到"
      : pastMax === null ? `今天最高 ${height} 板，前 4 天的还没取到`
      : `今天最高 ${height} 板，前 4 天最高 ${pastMax} 板${known.length < PAST_DAYS ? `（只取到 ${known.length} 天）` : ""}，低于前几天算高标回落`,
  });
  signals.push({
    id: "count", met: count === null ? null : count >= CYCLE_LINES.ignition, ref: "P0192", borrowed: true,
    text: count === null ? "涨停家数没取到" : `涨停 ${count} 家，满 ${CYCLE_LINES.ignition} 家算大面积涨停，满 ${CYCLE_LINES.climax} 家且 ${CYCLE_LINES.climaxHeight} 板以上算高潮`,
  });

  let stage = null;
  if (effect !== null && falling !== null && height !== null) {
    if (effect === "亏钱") stage = falling ? "退潮" : height >= CYCLE_LINES.high ? "分歧" : "混沌";
    else if (falling) stage = "修复";
    else if (count !== null && count >= CYCLE_LINES.climax && height >= CYCLE_LINES.climaxHeight) stage = "高潮";
    else if (height >= CYCLE_LINES.high) stage = "发酵";
    else if (count !== null && count >= CYCLE_LINES.ignition) stage = "启动";
    else if (count === null) missing.push("涨停家数");
    else stage = "混沌";
  }

  const notes = [];
  if (stage === "退潮") notes.push(`板高降到 ${CYCLE_LINES.high} 板以下才算退潮结束 [P0034]。`);
  if (stage === "发酵" || stage === "高潮") notes.push(`${CYCLE_LINES.ladder} 板以上、形成梯队才算龙头接力打开 [P0237]。`);
  const because = stage === null ? "" : `${effect}效应，${falling ? "高标回落" : `高标没回落，最高 ${height} 板`}。`;
  return { stage, effect, because, signals, notes, missing };
}

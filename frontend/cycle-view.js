// The mode tab's two blocks drawn from GET /api/cycle: 观察到的市场 (the day's
// figures, as they are) and 周期理解 (where they sit in the book's cycle, with
// the engine's own mode from the ledger set beside it, read only). Pure: each
// function turns the server's answer into HTML.
import { esc } from "./page-io.js";
import { modeName } from "./mode-words.js";

const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const MISSING = "没取到";
const MARK = { true: "够线", false: "没够", null: "不知道" };

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const monthDay = (date) => String(date ?? "").slice(5);
const signed = (value, digits = 1) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(digits)}%`;
const tone = (value) => (value > 0 ? " up" : value < 0 ? " down" : "");
const change = (value) => (finite(value) ? `<span class="n${tone(value)}">${signed(value, 2)}</span>` : '<span class="n">—</span>');
const pct = (ratio) => `${Math.round(ratio * 100)}%`;
const row = (label, body) => `<div class="cyc-row"><span>${esc(label)}</span><div>${body}</div></div>`;

// What day and moment the figures are for.
function when(cycle) {
  if (cycle.phase === "mid") {
    const at = new Date(cycle.servedAt);
    return Number.isFinite(at.getTime()) ? `盘中 ${CLOCK.format(at)}` : "盘中";
  }
  if (cycle.phase === "pre") return `上一交易日 ${monthDay(cycle.date)} 收盘`;
  if (cycle.phase === "post") return `${monthDay(cycle.date)} 收盘`;
  return "";
}

function tile(label, value, small = "") {
  return `<div><span>${esc(label)}</span><b class="n">${esc(value)}</b>${small ? `<span>${esc(small)}</span>` : ""}</div>`;
}

function followed({ count, avg, red }) {
  if (!count || !finite(avg)) return "没有";
  return `平均 <span class="n${tone(avg)}">${esc(signed(avg))}</span>，${count} 只里 ${red} 只红`;
}

function trillion(cny) {
  return cny >= 1e12 ? `${(cny / 1e12).toFixed(2)} 万亿` : `${Math.round(cny / 1e8)} 亿`;
}

/** 观察到的市场. `failed`: the last read got no answer. */
export function observedHtml(cycle, { failed = false } = {}) {
  const head = (label) => `<header><h2>观察到的市场</h2>${label ? `<span class="wb-cap">${esc(label)}</span>` : ""}</header>`;
  if (!cycle) return `<section class="cyc">${head("")}<p class="wb-empty">${failed ? "市场情况暂时读不到，工作台的服务可能没在运行。" : "正在读取市场情况。"}</p></section>`;
  const { limitUp, limitDown, broken, yesterday } = cycle;
  const tiles = `<div class="wb-tiles cyc-tiles">` +
    tile("涨停", limitUp ? `${limitUp.count} 家` : MISSING) +
    tile("跌停", limitDown ? `${limitDown.count} 家` : MISSING) +
    tile("炸板", broken ? `${broken.count} 家` : MISSING, broken && finite(broken.rate) ? `炸板率 ${pct(broken.rate)}` : "") +
    tile("最高", limitUp ? `${limitUp.maxHeight} 板` : MISSING) + "</div>";

  const lines = [];
  if (limitUp) lines.push(row("连板梯队", limitUp.ladder.length ? esc(limitUp.ladder.map((step) => `${step.height} 板 ${step.count} 只`).join("，")) : "没有连板"));
  lines.push(row("昨日涨停今天", yesterday ? followed(yesterday) : MISSING));
  if (yesterday) lines.push(row("昨日连板今天", followed(yesterday.ladder)));
  if (cycle.indices?.length) lines.push(row("指数", cycle.indices.map((index) => `${esc(index.name)} ${change(index.changePercent)}`).join("　")));
  lines.push(row("两市成交", finite(cycle.turnover) ? `${esc(trillion(cycle.turnover))}（${cycle.phase === "mid" ? "到现在" : "全天"}）` : MISSING));
  if (limitUp?.top.length)
    lines.push(row("最强", esc(limitUp.top.map((group) => `${group.industry} ${group.count} 家${group.leader ? `（领涨 ${group.leader} ${group.leaderStreak} 板）` : ""}`).join("，"))));
  if (cycle.history?.length) {
    const days = [...cycle.history].reverse().map((day) => `${monthDay(day.date)} ${day.missing ? "缺" : `${day.maxHeight} 板`}`);
    if (limitUp) days.push(`${cycle.phase === "pre" ? monthDay(cycle.date) : "今天"} ${limitUp.maxHeight} 板`);
    lines.push(row("近 5 日最高板", esc(days.join(" → "))));
  }
  lines.push(row("全市场涨跌家数", "没有来源"));

  const notes = [...(cycle.notes ?? []), "成交额只有今天的数，不和昨天比；前几天的最高板是收盘数。"];
  const stale = failed ? '<p class="wb-warn"><span>市场情况这次没读到，下面是上一次读到的。</span></p>' : "";
  return `<section class="cyc">${head(when(cycle))}${stale}${tiles}<div class="cyc-rows">${lines.join("")}</div>` +
    `${notes.map((note) => `<p class="wb-cap">${esc(note)}</p>`).join("")}</section>`;
}

// The engine's mode beside the book's reading; `mode` is GET /api/mode's view.
function engineLine(stage, mode) {
  if (!mode) return "";
  if (mode.source === "drill") return "上面的模式是合成演练造的，不拿来比。";
  if (!mode.plan) return mode.source === "ledger" ? "账本今天没有预案，没有引擎的判断可比。" : "没有进化账本，没有引擎的判断可比。";
  const engine = modeName(mode.plan.base);
  const said = `账本里引擎按上一交易日收盘判的是「${engine}」`;
  if (!stage) return `${said}。`;
  if (stage === "分歧") return `${said}。书里的「分歧」引擎没有对应的模式。`;
  return engine === stage ? `${said}，和这里一样。` : `${said}，和这里不一样。引擎看的是昨天，这里看的是今天的数。`;
}

/** 周期理解, from the server's reading; `mode` (GET /api/mode) for the comparison. */
export function cycleHtml(cycle, mode) {
  if (!cycle?.reading) return '<section class="cyc"><h2>周期理解</h2><p class="wb-empty">正在读取。</p></section>';
  const { stage, because, signals, notes, missing } = cycle.reading;
  const verdict = stage
    ? `<p class="cyc-verdict">按书看，像「<b>${esc(stage)}</b>」。</p><p class="cyc-because">${esc(because)}</p>`
    : `<p class="cyc-verdict">看不出。缺：${esc(missing.join("、"))}。</p>`;
  const rows = signals.map((signal) =>
    `<div class="cyc-sig${signal.met === true ? " is-met" : ""}"><div>${esc(signal.text)}</div>` +
    `<div class="cyc-mark">${MARK[signal.met]}</div><div class="cyc-ref">[${esc(signal.ref)}]${signal.borrowed ? " <small>线借引擎</small>" : ""}</div></div>`).join("");
  const engine = engineLine(stage, mode);
  return `<section class="cyc"><h2>周期理解</h2>${verdict}<div class="cyc-sigs">${rows}</div>` +
    notes.map((note) => `<p class="wb-cap">${esc(note)}</p>`).join("") +
    (engine ? `<p class="cyc-engine">${esc(engine)}</p>` : "") +
    '<p class="wb-cap">按《轮回》第二章：先看赚钱还是亏钱效应，再看连板高度 [P0020]。旧核止跌、新核反核、活口这些要人看，这里不判 [P0041]。只描述市场，不是买卖建议。</p></section>';
}

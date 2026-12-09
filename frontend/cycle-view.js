// What a look at the market saw, as the 复盘 tab draws it from a saved look
// (GET /api/mode/looks/:date): 观察到的市场 (the day's figures, as they are),
// 周期理解 (where they sit in the book's cycle, with the engine's own mode set
// beside it when a ledger is read), the auction's block and the day's list of
// looks. The mode tab uses only the auction's one-line summary. Pure: each
// function turns the server's answer into HTML.
import { esc } from "./page-io.js";
import { SWING_NOTE, bookPlace, modeName } from "./mode-words.js";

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
  if (cycle.waitingOpen) return `上一交易日 ${monthDay(cycle.date)} 收盘`;
  if (cycle.phase === "mid") {
    const at = new Date(cycle.servedAt);
    return Number.isFinite(at.getTime()) ? `盘中 ${CLOCK.format(at)}` : "盘中";
  }
  if (cycle.phase === "pre" || cycle.waitingOpen) return `上一交易日 ${monthDay(cycle.date)} 收盘`;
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
// The 高低切 row: who the high are and how they did, where the first boards cluster.
function highLowRow(highLow) {
  const high = highLow?.high, boards = highLow?.firstBoards;
  let left;
  if (!Array.isArray(high)) left = "前一交易日的涨停池没取到";
  else if (!high.length) left = "昨天没有 3 板以上的";
  else {
    const changes = high.map((stock) => stock.change).filter(finite);
    const names = high.slice(0, 4).map((stock) => stock.name || stock.symbol).join("、") + (high.length > 4 ? "等" : "");
    const avg = changes.length ? `今天平均 <span class="n${tone(changes.reduce((a, b) => a + b, 0) / changes.length)}">${esc(signed(changes.reduce((a, b) => a + b, 0) / changes.length))}</span>` : "今天涨跌没取到";
    const sealed = high.some((stock) => stock.sealed === null) ? "" : `，${high.filter((stock) => stock.sealed).length} 只还封着`;
    const down = high.some((stock) => stock.limitDown === null) ? "" : `，${high.filter((stock) => stock.limitDown).length} 只跌停`;
    left = `高位（昨天 3 板以上 ${high.length} 只：${esc(names)}）${avg}${sealed}${down}`;
  }
  let right;
  if (!Array.isArray(boards)) right = "今天的涨停池没取到";
  else if (!boards.length) right = "今天没有首板";
  else {
    const clusters = boards.filter((item) => item.count >= 3)
      .sort((a, b) => Number(b.isNew === true) - Number(a.isNew === true) || b.count - a.count);
    right = clusters.length
      ? `低位首板扎堆：${esc(clusters.map((item) => `${item.industry} ${item.count} 家${item.isNew === true ? "（新）" : ""}`).join("、"))}`
      : `低位首板没扎堆（最多的 ${esc(boards[0].industry)} ${boards[0].count} 家）`;
  }
  return row("高低切", `${left}；${right}`);
}

export function observedHtml(cycle, { failed = false, tiles: withTiles = true } = {}) {
  const head = (label) => `<header><h2>观察到的市场</h2>${label ? `<span class="wb-cap">${esc(label)}</span>` : ""}</header>`;
  if (!cycle) return `<section class="cyc">${head("")}<p class="wb-empty">${failed ? "市场情况这次没读到，15 秒后再试。" : "正在读取市场情况。"}</p></section>`;
  const { limitUp, limitDown, broken, yesterday } = cycle;
  const tiles = !withTiles ? "" : `<div class="wb-tiles cyc-tiles">` +
    tile("涨停", limitUp ? `${limitUp.count} 家` : MISSING) +
    tile("跌停", limitDown ? `${limitDown.count} 家` : MISSING) +
    tile("炸板", broken ? `${broken.count} 家` : MISSING, broken && finite(broken.rate) ? `炸板率 ${pct(broken.rate)}` : "") +
    tile("最高", limitUp ? `${limitUp.maxHeight} 板` : MISSING) + "</div>";

  const lines = [];
  if (limitUp) lines.push(row("连板梯队", limitUp.ladder.length ? esc(limitUp.ladder.map((step) => `${step.height} 板 ${step.count} 只`).join("，")) : "没有连板"));
  lines.push(row("昨日涨停今天", yesterday ? followed(yesterday) : MISSING));
  if (yesterday) lines.push(row("昨日连板今天", followed(yesterday.ladder)));
  if (cycle.indices?.length) lines.push(row("指数", cycle.indices.map((index) => `${esc(index.name)} ${change(index.changePercent)}`).join("　")));
  lines.push(row("两市成交", finite(cycle.turnover) ? `${esc(trillion(cycle.turnover))}（${(cycle.basis ?? (cycle.phase === "mid" ? "live" : "close")) === "live" ? "到现在" : "全天"}）` : MISSING));
  if (limitUp?.top.length)
    lines.push(row("最强", esc(limitUp.top.map((group) => `${group.industry} ${group.count} 家${group.leader ? `（领涨 ${group.leader} ${group.leaderStreak} 板）` : ""}`).join("，"))));
  if (cycle.highLow) lines.push(highLowRow(cycle.highLow));
  if (cycle.history?.length) {
    const days = [...cycle.history].reverse().map((day) => `${monthDay(day.date)} ${day.missing ? "缺" : `${day.maxHeight} 板`}`);
    if (limitUp) days.push(`${cycle.phase === "pre" || cycle.waitingOpen ? monthDay(cycle.date) : "今天"} ${limitUp.maxHeight} 板`);
    lines.push(row("近 5 日最高板", esc(days.join(" → "))));
  }
  lines.push(row("全市场涨跌家数", "没有来源"));

  const notes = [...(cycle.notes ?? []), "成交额只有今天的数，不和昨天比；前几天的最高板是收盘数。"];
  const stale = failed ? '<p class="wb-warn"><span>市场情况这次没读到，下面是上一次读到的。</span></p>' : "";
  return `<section class="cyc">${head(when(cycle))}${stale}${tiles}<div class="cyc-rows">${lines.join("")}</div>` +
    `${notes.map((note) => `<p class="wb-cap">${esc(note)}</p>`).join("")}</section>`;
}

// ---- the looks (GET /api/mode/looks/:date) ----

const YESTERDAY_MISSING = "上一交易日的涨停池没取到";
// How the previous trading day's limit-ups opened, in one line.
function openedLine(yesterday) {
  if (!yesterday) return YESTERDAY_MISSING;
  const parts = [`昨天涨停 ${yesterday.count} 只`];
  if (finite(yesterday.avg)) parts.push(`平均${yesterday.avg < 0 ? "低开" : yesterday.avg > 0 ? "高开" : "平开"} ${signed(yesterday.avg)}`);
  if (finite(yesterday.sealed)) parts.push(`一字 ${yesterday.sealed} 只`);
  parts.push(`高开 ${yesterday.up} 只`, `低开 ${yesterday.down} 只`);
  return parts.join("，");
}

/** How yesterday's limit-ups opened at an auction look, in one line (the mode tab's before 10:00). */
export const auctionSummary = (record) => openedLine(record?.auction?.yesterday ?? null);

/** The auction's block: the indices' auction and how yesterday's limit-ups opened. */
export function auctionHtml(record) {
  const { indices = [], yesterday = null } = record?.auction ?? {};
  const at = new Date(record?.at);
  const stamp = `${monthDay(record?.date)} ${Number.isFinite(at.getTime()) ? CLOCK.format(at) : ""} 看的`.trim();
  const caps = [];
  if (indices.some((index) => !index.settled) || (yesterday && !yesterday.settled)) caps.push("竞价中，还没定。");
  if (yesterday && yesterday.quoted < yesterday.count) caps.push(`${yesterday.count - yesterday.quoted} 只没有报价。`);
  return `<section class="cyc cyc-auction"><header><h2>竞价</h2><span class="wb-cap">${esc(stamp)}</span></header><div class="cyc-rows">` +
    row("指数", indices.map((index) => `${esc(index.name)} ${change(index.changePercent)}`).join("　")) +
    row("昨日涨停", esc(openedLine(yesterday))) + "</div>" +
    caps.map((cap) => `<p class="wb-cap">${esc(cap)}</p>`).join("") + "</section>";
}

const KEY_BOARD_TIMES = ["10:00", "11:30", "14:30", "15:00"];
const minutesOf = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
// Who took a look, in words.
const byWhom = (item) => (item.trigger === "manual" ? "你刷新" : item.kind === "auction" ? "竞价" : item.keyTime === "15:00" ? "收盘" : "到点");
function whatSaid(item, planned) {
  if (item.kind === "auction") return openedLine(item.auction?.yesterday ?? null);
  if (!item.complete) return `没看全：缺${(item.missing ?? []).join("、") || "数"}`;
  if (!item.stage) return "看不出，模式不动";
  if (item.trigger === "manual") {
    const at = CLOCK.format(new Date(item.at));
    const next = KEY_BOARD_TIMES.find((time) => time > at);
    return `现在看像${item.stage}；${next ? `模式到 ${next} 再定` : "模式到明天再定"}`;
  }
  return `${item.stage}：${item.because ?? ""}${item.changed && !planned ? ` 切到${item.stage}` : ""}`;
}

/** The day's looks, one row each (a key time's retries folded into one). `planned`: a plan is in force, whose own trail says the switches. */
export function lookListHtml(day, { planned = false } = {}) {
  const items = day?.items ?? [];
  const label = day?.isToday ? "今天" : monthDay(day?.date);
  if (!items.length) return `<section class="look-list"><h2>${esc(label)}看盘</h2><p class="wb-empty">${esc(`${label} 没有看盘记录。`)}</p></section>`;
  const rows = items.map((item) => {
    const first = CLOCK.format(new Date(item.at));
    let when = item.trigger === "key" && item.keyTime ? item.keyTime : first;
    if (item.trigger === "key" && item.keyTime && minutesOf(first) - minutesOf(item.keyTime) > 10) when += `（${first} 才看）`;
    const done = CLOCK.format(new Date(item.doneAt));
    const later = item.complete && item.attempts > 1 && done !== first ? ` … ${done} 补齐` : "";
    return `<li><time class="n">${esc(when)}</time><span class="look-by">${esc(byWhom(item))}${esc(later)}</span><span>${esc(whatSaid(item, planned))}</span></li>`;
  }).join("");
  return `<section class="look-list"><h2>${esc(day?.isToday ? label : `${label} `)}看了 ${items.length} 次</h2><ol>${rows}</ol></section>`;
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

/**
 * 周期理解, from the server's reading; `mode` (GET /api/mode) for the
 * comparison; `judged` the look's judgment with the mode in force
 * (cycle-reading.mjs judgeStage), said instead of the bare reading when there is one.
 * `fold`: the verdict, its reason and the book's place stay in view, the
 * signals and every note behind 看依据 (the 复盘 tab); `open`: drawn opened.
 */
export function cycleHtml(cycle, mode, judged = null, { fold = false, open = false } = {}) {
  if (!cycle?.reading) return '<section class="cyc"><h2>周期理解</h2><p class="wb-empty">正在读取。</p></section>';
  const { signals, notes, missing } = cycle.reading;
  const stage = judged?.stage ?? cycle.reading.stage;
  const because = judged?.stage ? judged.because : cycle.reading.because;
  const place = bookPlace(stage);
  const verdict = stage
    ? `<p class="cyc-verdict">按书看，像「<b>${esc(stage)}</b>」。</p><p class="cyc-because">${esc(because)}</p>` +
      (place ? `<p class="wb-cap">${esc(`书里：${place}。`)}</p>` : "")
    : `<p class="cyc-verdict">看不出。缺：${esc(missing.join("、"))}。</p>`;
  const rows = signals.map((signal) =>
    `<div class="cyc-sig${signal.met === true ? " is-met" : ""}"><div>${esc(signal.text)}</div>` +
    `<div class="cyc-mark">${MARK[signal.met]}</div><div class="cyc-ref">[${esc(signal.ref)}]${signal.borrowed ? " <small>线借引擎</small>" : ""}</div></div>`).join("");
  const highLow = cycle.reading.highLow;
  const highLowLine = highLow
    ? `<p class="cyc-hl"><b>高低切</b> ${esc(highLow.text)}${highLow.refs.length ? ` <span class="cyc-ref">${highLow.refs.map((ref) => `[${esc(ref)}]`).join(" ")}</span>` : ""}</p>` +
      '<p class="wb-cap">高低切按行业分，跨行业的概念（比如量子科技）认不出。</p>'
    : "";
  const engine = engineLine(stage, mode);
  const why = `<div class="cyc-sigs">${rows}</div>` +
    notes.map((note) => `<p class="wb-cap">${esc(note)}</p>`).join("") + highLowLine +
    (engine ? `<p class="cyc-engine">${esc(engine)}</p>` : "") +
    `<p class="wb-cap">${esc(SWING_NOTE)}</p>` +
    '<p class="wb-cap">按《轮回》第二章：先看赚钱还是亏钱效应，再看连板高度 [P0020]。旧核止跌、新核反核、活口这些要人看，这里不判 [P0041]。只描述市场，不是买卖建议。</p>';
  return `<section class="cyc"><h2>周期理解</h2>${verdict}${fold ? `<details class="cyc-why" data-fold="why"${open ? " open" : ""}><summary>看依据</summary>${why}</details>` : why}</section>`;
}

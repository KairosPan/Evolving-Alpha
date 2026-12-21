// The evolution tab's two ledger pages, 今天 and 改动: markup from the
// server's answers (GET /api/evolution/today and /changes; evolution-service.mjs
// writes every sentence and number in them), and the reader that keeps the
// page on screen current. Everything placed into the markup is escaped.
import { esc, readJson } from "./page-io.js";
import { shareText } from "./mode-words.js";

const READ_MS = { today: 60_000, changes: 300_000 };
const NOT_BUILT = "进化账本还没有建立，所以这里没有真实的结果和改动。";
const MINUS = "−";

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const monthDay = (date) => esc(String(date ?? "").slice(5));
const tone = (value) => (finite(value) && value > 0 ? " up" : finite(value) && value < 0 ? " down" : "");
function pct(ratio, digits = 1) {
  if (!finite(ratio)) return "—";
  const text = (Math.round(Number((Math.abs(ratio) * 100 * 10 ** digits).toPrecision(12))) / 10 ** digits).toFixed(digits);
  return Number(text) === 0 ? `${text}%` : `${ratio < 0 ? MINUS : "+"}${text}%`;
}
const row = (name, small, middle, middleClass, last) =>
  `<div class="evo-row"><div><strong>${esc(name)}</strong>${small ? `<small>${esc(small)}</small>` : ""}</div><div${middleClass ? ` class="${middleClass}"` : ""}>${middle}</div><div>${last}</div></div>`;

function problemHtml(problem) {
  const notBuilt = problem.code === "NO_STORE" || problem.code === "NO_LEDGER";
  return `<section class="evo-empty">${notBuilt ? `<p class="wb-empty">${NOT_BUILT}</p><p class="wb-cap">${esc(problem.message)}</p>` : `<p class="wb-empty">${esc(problem.message)}</p>`}` +
    '<p><a href="#mode">去模式栏看合成演练</a></p></section>';
}

function waitingLine(item, today) {
  const prefix = item.decisionDate === today ? "今天" : `${String(item.decisionDate).slice(5)} `;
  const how = item.buy?.how ?? "";
  const bought = finite(item.buy?.price) ? `${prefix}买入，按${how} ${item.buy.price.toFixed(2)} 算`
    : how.startsWith("今天开盘 ") ? how : `${prefix}买入，${how}`;
  return `${bought}；${finite(item.last) ? `现价 ${item.last.toFixed(2)}` : "现价还没有"}`;
}

/** 今天, from GET /api/evolution/today. */
export function todayHtml(data, { failed = false } = {}) {
  if (!data) return failed ? '<p class="wb-warn"><span>账本暂时读不到，工作台的服务可能没在运行。</span></p>' : '<p class="wb-empty">正在读取账本。</p>';
  if (data.problem) return problemHtml(data.problem);
  const head = `<section class="evo-head">${data.behind ? `<p>${esc(data.behind.message)}</p>` : ""}<p>${esc(data.headline)}</p></section>`;

  const settled = data.settled.rows.length
    ? data.settled.rows.map((item) => row(item.name, item.title, item.status === "FILLED" ? pct(item.r) : "0", `n${item.status === "FILLED" ? tone(item.r) : ""}`, esc(item.text))).join("")
    : '<p class="wb-empty">这一次没有结算到信号。</p>';
  const waiting = data.waiting.length
    ? data.waiting.map((item) => row(item.name, item.title, `${pct(item.vsBuy)}<small>未结算</small>`, `n${tone(item.vsBuy)}`, esc(waitingLine(item, data.date)))).join("")
    : '<p class="wb-empty">没有还在持有的信号。</p>';

  const { reconcile } = data;
  const days = reconcile.days.map((day) =>
    `<div class="evo-day"><time class="n">${monthDay(day.date)}</time><strong${day.status === "done" ? "" : ' class="is-quiet"'}>${esc(day.head)}</strong><div>${esc(day.text)}</div></div>`).join("");
  const s = reconcile.summary;
  const summary = reconcile.days.length
    ? `<p class="wb-cap">${esc(`近 30 天纠错、已经对完账的 ${s.corrected} 天里，${s.better} 天比原预案好，${s.same} 天一样，${s.worse} 天差；还有 ${s.waiting} 天等结算${s.incomplete ? `，${s.incomplete} 天数据不全` : ""}。${reconcile.note}`)}</p>`
    : '<p class="wb-empty">近 30 天没有纠错。</p>';

  const tomorrow = data.tomorrow;
  const notes = tomorrow
    ? [...tomorrow.shares.map((item) => `<div class="evo-note"><strong>${esc(item.title)}</strong><small>${esc(`${item.mode}：预算 ${shareText(item.from)} → ${shareText(item.to)}`)}</small></div>`),
      ...tomorrow.changes.map((item) => `<div class="evo-note"><strong>${esc(item.head)}</strong><small>${esc(item.text)}</small></div>`)].join("") || '<p class="wb-empty">预算没有变。</p>'
    : '<p class="wb-empty">还没有冻结过预算表。</p>';
  const bought = data.bought
    ? `<p class="evo-box">近 ${esc(data.bought.days)} 天系统给了 <b class="n">${esc(data.bought.signals)}</b> 个信号，你买了其中 <b class="n">${esc(data.bought.bought)}</b> 个。<a href="#holdings/mine">看持仓</a></p>`
    : "";

  return `${head}<div class="wb-two"><section>` +
    `<h2>刚结算的<small>${monthDay(data.settled.date)} 那一次，买没买都算</small></h2>${settled}` +
    `<h2>还在等结算的<small>只是现价，不汇总</small></h2>${waiting}` +
    `<h2>纠错对不对</h2>${days}${summary}</section>` +
    `<aside><h2>系统为 ${tomorrow ? monthDay(tomorrow.date) : "下一天"} 调了什么</h2>${notes}${bought}</aside></div>`;
}

/** 改动, from GET /api/evolution/changes. */
export function changesHtml(data, { failed = false } = {}) {
  if (!data) return failed ? '<p class="wb-warn"><span>账本暂时读不到，工作台的服务可能没在运行。</span></p>' : '<p class="wb-empty">正在读取账本。</p>';
  if (data.problem) return problemHtml(data.problem);
  const c = data.comparison;
  const shown = c?.verified && (c.literal || c.cash);
  const comparison = shown
    ? `<h2>进化到底有没有用<small>截至 ${esc(c.week)} 的周报</small></h2>` +
      [c.literal, c.cash].filter(Boolean).map((item) => row(item.label, item.days ? `前向 ${item.days} 日` : "", esc(item.mean), "n", esc(`误差范围 ${item.interval}。${item.verdict}`))).join("") +
      `<p class="wb-cap">${esc(c.note)}</p>`
    : `<h2>进化到底有没有用</h2><p class="wb-empty">${esc(c?.note ?? "")}</p>`;
  const adaptive = data.adaptive
    ? row("自适应预算比固定预算", `${String(data.adaptive.date).slice(5)} 为止 ${data.adaptive.days} 天`, `${pct(data.adaptive.mean, 2)}/日`, "n", esc(data.adaptive.note))
    : "";
  const inFlight = data.inFlight.length
    ? data.inFlight.map((item) => row(item.title, item.what, "", "", esc(`${item.stage}，${String(item.since).slice(5)} 开始，最多 ${item.maxDays} 天`))).join("")
    : '<p class="wb-empty">没有正在检验的改动。</p>';
  const versions = data.versions.length
    ? `<ol class="evo-versions">${data.versions.map((item) => `<li><span class="n">v${esc(item.ordinal)}</span><time class="n">${monthDay(item.date)}</time>${esc(item.text)}</li>`).join("")}</ol>`
    : '<p class="wb-empty">还没有版本。</p>';
  const library = data.library.map((playbook) =>
    `<details class="evo-pb"><summary><strong>${esc(playbook.title)}</strong><small>${esc(playbook.statusText)}</small></summary>` +
    `<p>${esc(`${playbook.entryText}；${playbook.exitText}。能做的模式：${playbook.modes.join("、")}。`)}</p>` +
    `<ol class="evo-passages">${playbook.passages.map((passage) => `<li><span class="n">${esc(passage.id)}</span>${esc(passage.text)}</li>`).join("")}</ol></details>`).join("");
  const days = data.ledger.days;
  const ledger = days.length ? `<p>${esc(`账本 ${days.length} 段，${String(days[0]).slice(5)} 到 ${String(days.at(-1)).slice(5)}。`)}</p>` : "";
  const reports = data.ledger.reports.length
    ? `<ul class="evo-reports">${data.ledger.reports.map((report) => `<li>${esc(`周报 ${report.isoWeek}（${String(report.date).slice(5)}）${report.verified ? "" : "，文件被改动过"}`)}</li>`).join("")}</ul>`
    : '<p class="wb-cap">还没有周报。</p>';
  return `<div class="wb-two"><section>${comparison}${adaptive}<h2>正在检验的改动</h2>${inFlight}<h2>版本</h2>${versions}` +
    `<h2>打法库<small>每个打法的买卖规则，和它出自《轮回》的哪几段</small></h2>${library}</section>` +
    `<aside><h2>等你签字</h2><p class="wb-cap">${esc(data.signoff)}</p><h2>账本</h2>${ledger}${reports}</aside></div>`;
}

/**
 * Reads the ledger page on screen: setActive("today" | "changes" | null).
 * 今天 is read again every minute (its prices move), 改动 every five. A
 * failed read keeps what was shown. `timers` is { setTimeout, clearTimeout }.
 */
export function createEvolutionData({ onChange, timers = globalThis }) {
  const shown = { today: null, changes: null };
  const failed = { today: false, changes: false };
  let active = null, timer, readId = 0;

  async function read(sub) {
    timers.clearTimeout(timer);
    const id = ++readId;
    try {
      shown[sub] = await readJson(`/api/evolution/${sub}`);
      failed[sub] = false;
    } catch {
      failed[sub] = true;
    }
    if (id !== readId || active !== sub) return;
    onChange();
    timer = timers.setTimeout(() => read(sub), READ_MS[sub]);
  }

  return {
    render(sub) {
      const html = sub === "changes" ? changesHtml : todayHtml;
      const stale = failed[sub] && shown[sub] ? '<p class="wb-warn"><span>账本这次没读到，下面是上一次读到的。</span></p>' : "";
      return stale + html(shown[sub], { failed: failed[sub] });
    },
    setActive(sub) {
      const next = sub === "today" || sub === "changes" ? sub : null;
      if (next === active) return;
      active = next;
      readId += 1;
      timers.clearTimeout(timer);
      if (next) read(next);
    },
  };
}

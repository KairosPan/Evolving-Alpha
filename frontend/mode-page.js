// The mode tab, and what goes with it on every tab: the chip in the top bar
// (the mode in force; opened, it says the mode is the market's and offers
// 放弃计划, the owner's one correction), the banner while a drill is on, and
// the line the holdings tab shows when today gives no budget. The mode is the
// market's to judge (2026-12-08): the seven modes are shown, not offered.
// The tab looks forward (2026-12-08): it guides the trading day ahead, today
// until the close and the next trading day after it. What to watch comes from
// today's latest look (GET /api/mode/looks/:date); everything that looks back
// (the figures, every look, the closing review, earlier days) is the 复盘 tab's.
// The markup is built by the four pure functions below from the server's view
// (GET /api/mode); createModeUI holds the state, reads and writes.
import { esc, readJson, writeJson } from "./page-io.js";
import { auctionSummary } from "./cycle-view.js";
import {
  MEMORY_STAGES, MODE_NAMES, SWING_NOTE, bookPlace, buyRuleText, conditionLines, conditionText, entryRuleText, exitRuleText, modeName, priorityText, reasonText, rowOf,
  sellRuleText, shareText, signalNote, splitStage,
} from "./mode-words.js";

// For one of the ten stages, a link to it in 记忆.
const memoryLink = (stage) =>
  MEMORY_STAGES.includes(stage) ? ` <a class="mode-memory" href="${esc(`#memory/stage/${encodeURIComponent(stage)}`)}">${esc(`记忆里的${stage}`)}</a>` : "";
// Where the big name sits in the book (design 2026-12-09), with the link to 记忆; nothing for a name the book has no place for.
const bookLine = (stage) => (bookPlace(stage) ? `<p class="wb-cap mode-book">${esc(`书里：${bookPlace(stage)}。`)}${memoryLink(stage)}</p>` : "");

// A folded part (design 2026-12-09), drawn open when the user left it open; `folds` holds the
// keys of the open ones. `summary` is markup, escaped by the caller.
const foldHtml = (key, cls, summary, body, folds) =>
  `<details class="${cls}" data-fold="${esc(key)}"${folds.has(key) ? " open" : ""}><summary>${summary}</summary>${body}</details>`;

const MODE_MS = 20000;
const SIGNALS_MS = 15000;
const SIGNALS_IDLE_MS = 60000;
// Today's looks are read every 20 s while the tab is on screen; every 5 s while a look is under way.
const LOOKS_MS = 20000;
// The key times, as the owner reads them.
const KEY_STEPS = [["09:25", "9:25 竞价"], ["10:00", "10:00"], ["11:30", "11:30"], ["14:30", "14:30"], ["15:05", "15:05 收盘"]];
const MARK = { true: "够线", false: "没够", null: "不知道" };
const RUNNING_MS = 5000;
// A refresh may take the server up to 20 s to answer.
const REFRESH_TIMEOUT_MS = 25000;
// A bar is full at the largest share a playbook can get (the engine's cap).
const FULL_SHARE = 0.25;
const COUNT = ["零", "一", "两", "三", "四", "五", "六", "七", "八", "九"];
const STATUS = { preview: "盘前预案", "on-plan": "按预案", market: "市场判定", corrected: "已纠错", abandoned: "已放弃" };
const CONFIRM = "确认放弃？今天不能撤回";
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const OFF_LABEL = { paused: "停用", observing: "观察" };
const NOT_BUILT = "账本还没建：模式按看盘判定，没有预算。";
const HOW_TO_BUILD =
  "账本要先给尺子签字，再在命令行跑 init，之后每个交易日收盘后跑一次 daily；步骤在 packages/README.md 的 E3 一节和 docs/evolution-runbook.md。" +
  "建好以后，启动工作台时把环境变量 LUNHUI_EVOLUTION_STORE 指到账本所在的目录。";
const HOLDINGS_NOTE = "系统今天不新开仓。手里的几只照各自的卖出规则走。";
// 今天的操作 (GET /api/plan, design §7.10): read every 5 s in the session, every 20 s otherwise.
const PLAN_MS = 5000;
const PLAN_IDLE_MS = 20000;
// The line under the block; the server's view says the first sentence too (plan-view.mjs NOTE).
const OPS_NOTE = "这是系统给自己的模拟账户定的操作，成交是模拟的。";
const OPS_HOW = '点一条看详细；"作废"要点两次。';
const OPS_TAGS = { buy: ["买", "is-buy"], hold: ["持", "is-hold"], skip: ["不做", "is-skip"] };
const OPS_NO_ANSWER = "没收到回音（网络不通或服务太慢）。看看办没办成，没办成就再点一次。";
const OPS_NOT_DONE = "没办成，稍后再试。";
const DONE_BEFORE = "这一下之前已经办过了。";
const CONFIRM_VOID = "确定作废？再点一次";
const CONFIRM_VOID_ALL = "确定整份作废？再点一次";

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const monthDay = (date) => String(date).slice(5);
const count = (n) => COUNT[n] ?? String(n);
const off = (disabled) => (disabled ? " disabled" : "");
const modeOf = (plan, id) => plan.modes.find((mode) => mode.id === id);
const budgetOf = (plan, id) => modeOf(plan, id)?.budget ?? 0;

// What a mode does: how many playbooks it funds and with how much.
function does(plan, id) {
  const funded = (modeOf(plan, id)?.playbooks ?? []).filter((playbook) => playbook.share > 0).length;
  return funded ? `做${count(funded)}个打法，预算 ${shareText(budgetOf(plan, id))}` : "系统空仓";
}
// One step of the day's trail. Lines from before 2026-12-08 are the owner's own switches.
const stepWords = ({ action, by, stage, to }) =>
  action === "abandon" ? "你放弃了计划" : by === "market" ? `市场判定 ${stage ?? modeName(to)}` : action === "restore" ? "你回到盘前预案" : `你切到${modeName(to)}`;
// The big name: the market's stage when the market set the mode (分歧 has no mode of its own), else the mode in force.
function shownName(view) {
  const { plan, market } = view;
  return plan.status === "market" && market?.stage ? market.stage : modeName(plan.current);
}
// The big name as 记忆 wants it, to open on today's stage: null when there is none to give
// (no view, or no plan and no market yet). A plan given up still shows its name.
export function shownStage(view) {
  if (!view) return null;
  if (view.plan) return shownName(view);
  return view.market ? (view.market.stage ?? modeName(view.market.mode)) : null;
}

// 放弃计划, the owner's one correction: a first click asks, the second sends.
// `at` marks the chip's twin of the page's control.
function abandonControls(plan, { sending = false, confirming = false, at = null } = {}) {
  const mark = at ? ` data-plan-at="${at}"` : "";
  const fixed = !plan.canCorrect || sending || plan.abandoned;
  if (confirming && !fixed)
    return `<button type="button" class="wb-btn"${mark} data-plan="abandon-confirm">${CONFIRM}</button>` +
      `<button type="button" class="wb-btn plain"${mark} data-plan="abandon-cancel">取消</button>`;
  return `<button type="button" class="wb-btn"${mark} data-plan="abandon"${off(fixed)}>放弃计划</button>`;
}

/**
 * The chip in the top bar; `open` adds the panel under it. Its button carries
 * data-plan-at="chip", which tells it from the same control on the mode page:
 * the shell finds a button again by its data attributes when it puts keyboard
 * focus back after a redraw.
 */
export function chipHtml(view, { open = false, sending = false, failed = false, confirming = false } = {}) {
  if (!view) return `<span class="wb-chip is-off">${failed ? "模式读不到" : "模式读取中"}</span>`;
  const { plan, market } = view;
  if (!plan)
    return market
      ? `<a class="wb-chip" href="#mode"><b>${esc(market.stage ?? modeName(market.mode))}</b><small>${market.carried ? `沿用 ${esc(monthDay(market.date))}` : "市场判定"}</small></a>`
      : '<a class="wb-chip is-off" href="#mode">没有预案</a>';
  const button = `<button type="button" class="wb-chip${plan.abandoned ? " is-gone" : ""}" data-plan="chip" aria-haspopup="dialog" aria-expanded="${open ? "true" : "false"}">` +
    `<b>${esc(shownName(view))}</b><small>${STATUS[plan.status] ?? ""}</small></button>`;
  if (!open) return button;
  const why = plan.canCorrect ? `模式由市场判定，盘前预案是${esc(modeName(plan.base))}。` : esc(plan.whyNot);
  return `${button}<div class="wb-pop" role="dialog" aria-label="模式"><p class="wb-cap">${why}</p>` +
    `<div class="pop-acts">${abandonControls(plan, { sending, confirming, at: "chip" })}</div></div>`;
}

/** The line across every tab while a drill is on; nothing otherwise. */
export function drillBannerHtml(view) {
  return view?.source === "drill"
    ? '<p class="wb-drill"><span>合成演练，数字不是结果。模式跟着真实市场判定，放弃计划随时能试，不会留下记录。</span><button type="button" data-plan="drill-off">结束演练</button></p>'
    : "";
}

/**
 * What the holdings tab shows on top when today's row in force gives nothing.
 * In a drill the line says so itself: the holdings under it are real.
 */
export function holdingsNoteHtml(view) {
  const plan = view?.plan;
  if (!plan?.isToday || !(plan.abandoned || budgetOf(plan, plan.current) === 0)) return "";
  return `<p class="wb-warn"><span>${view.source === "drill" ? "演练：" : ""}${HOLDINGS_NOTE}</span></p>`;
}

// The one sentence under the big name.
function say(view) {
  const { plan, market } = view;
  const watched = plan.playbooks.length;
  const observing = `${count(watched)}个打法都还在观察，哪个模式下都没有预算，模式变了也不会改变什么。`;
  const row = (id) => (plan.allObserving ? observing : `${modeName(id)}模式下${does(plan, id)}。`);
  const last = plan.corrections.at(-1);
  if (plan.status === "preview") return `${plan.isToday ? "今天" : `${monthDay(plan.date)} `}的盘前预案是${modeName(plan.base)}。${row(plan.base)}`;
  if (plan.abandoned) return `${last.clock} 你放弃了今天的计划。今天不再新增，信号照常记账。`;
  const then = plan.allObserving ? observing : budgetOf(plan, plan.current) ? `这个模式下${does(plan, plan.current)}。` : "这个模式下系统空仓，今天不再新增。";
  if (plan.status === "market") {
    const stage = market?.stage ?? modeName(plan.current);
    const split = splitStage(stage) ? `预算用引擎「${modeName(rowOf(stage))}」那一行。` : "";
    return `${last.clock} 市场判定切到${stage}${market?.because ? `：${market.because}` : "。"}${split}${then}`;
  }
  if (plan.status === "corrected") return `${last.clock} 你把模式切到了${modeName(plan.current)}。${then}`;
  if (last) return `${last.clock} 你回到了盘前预案。${row(plan.base)}`;
  // A drill can be looked at any hour, so it reads as a session under way.
  if (view.source === "drill" || view.phase === "mid") return `按盘前预案在跑。10:00、11:30、14:30 到点看一次市场，判出别的模式就切换。${row(plan.base)}`;
  return `今天一直按盘前预案在跑。${row(plan.base)}`;
}

// The seven modes as they stand, not to be clicked: the one in force filled,
// the plan's own outlined, each with its budget (none without a plan).
// `split` is the judged name when it uses another name's row (分歧, 回踩).
function railHtml(modes, { current, base = null, split = null, budgets = true }) {
  return modes.map((mode) => {
    const isCurrent = mode.id === current;
    const isBase = mode.id === base && !isCurrent;
    const budget = budgets ? (mode.budget > 0 ? shareText(mode.budget) : "空仓") : "";
    const small = [isBase ? "盘前" : "", split && isCurrent ? `${split}时用这一行` : "", budget].filter(Boolean).join(" ");
    return `<div class="mode-opt${isCurrent ? " is-current" : isBase ? " is-base" : ""}" role="listitem"${isCurrent ? ' aria-current="true"' : ""}>` +
      `<b>${esc(mode.name)}</b>${small ? `<small>${esc(small)}</small>` : ""}</div>`;
  }).join("");
}
const RAIL_LABEL = "七个模式，实心的是现在的，虚线框是盘前预案";

function playbookRows(plan, shown) {
  const row = modeOf(plan, shown);
  const full = Math.max(FULL_SHARE, ...plan.modes.flatMap((mode) => mode.playbooks.map((playbook) => playbook.share)));
  return plan.playbooks.map((playbook) => {
    const { share = 0, reason = null } = row?.playbooks.find((item) => item.id === playbook.id) ?? {};
    if (share > 0)
      return `<div class="mode-pb"><div><strong>${esc(playbook.title)}</strong><small>${esc(`${entryRuleText(playbook.entry)}；${exitRuleText(playbook.exit)}`)}</small></div>` +
        `<div class="mode-bar"><span style="width: ${((share / full) * 100).toFixed(1)}%"></span></div><div class="n">${shareText(share)}</div></div>`;
    return `<div class="mode-pb is-off"><div><strong>${esc(playbook.title)}</strong><small>${esc(reasonText(reason))}</small></div><div></div><div class="mode-off">${OFF_LABEL[reason] ?? "不做"}</div></div>`;
  }).join("");
}

function change(value) {
  if (!finite(value)) return '<span class="n">—</span>';
  const tone = value > 0 ? " up" : value < 0 ? " down" : "";
  return `<span class="n${tone}">${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}%</span>`;
}
function signalRows(plan, shown, givenUp, quotes) {
  const titles = new Map(plan.playbooks.map((playbook) => [playbook.id, playbook]));
  const row = modeOf(plan, shown);
  return plan.signals.map((signal) => {
    const quote = quotes.find((item) => item?.signalId === signal.signalId);
    const playbook = titles.get(signal.playbookId);
    // With the plan given up there is no row: only observation still explains itself.
    const reason = givenUp ? (playbook?.status === "shadow" ? "observing" : null) : row?.playbooks.find((item) => item.id === signal.playbookId)?.reason ?? null;
    const note = signalNote({ reason, abandoned: givenUp, entry: signal.entry, quote });
    const quiet = Boolean(reason) || givenUp;
    return `<div class="mode-sig"><div><strong>${esc(typeof quote?.name === "string" && quote.name ? quote.name : signal.code)}</strong><small>${esc(playbook?.title ?? signal.playbookId)}</small></div>` +
      `<div>${esc(conditionText(signal.entry))}</div><div class="n">${finite(quote?.last) ? quote.last.toFixed(2) : "—"} ${change(quote?.changePercent)}</div>` +
      `<div${quiet ? ' class="mode-off"' : ""}>${esc(note)}</div></div>`;
  }).join("");
}

function emptyPage(view, sending, folds) {
  const { problem } = view;
  const notBuilt = problem?.code === "NO_STORE" || problem?.code === "NO_LEDGER";
  const reason = esc(problem?.message ?? "现在没有预案。");
  // Without a ledger the page says so in one line; why, and how to build one, are folded.
  const how = notBuilt ? foldHtml("build", "mode-build", "怎么建账本", `<p class="wb-cap">${reason}</p><p class="wb-cap">${HOW_TO_BUILD}</p>`, folds) : "";
  return `<div class="mode-none"><div class="mode-none-row"><p>${notBuilt ? NOT_BUILT : reason}</p>` +
    `<button type="button" class="wb-btn" data-plan="drill-on"${off(sending)}>看合成演练</button></div>${how}` +
    '<p class="wb-cap">合成演练是一份造出来的账本，用来看这一页接上账本以后的样子。里面的数字和证券都是示意。</p></div>';
}

// Which day the tab guides: today until the close, then the next trading day.
function guidedDay(view) {
  if (view.phase === "unknown") return "交易日历缺失，不知道该指导哪一天";
  if (view.phase === "mid") return `今天 ${monthDay(view.date)} 盘中`;
  if (view.phase === "pre") return `今天 ${monthDay(view.date)} 盘前`;
  return view.next ? `下一个交易日 ${monthDay(view.next)} 盘前` : "下一个交易日盘前";
}
const isAhead = (view) => view.phase !== "pre" && view.phase !== "mid";

// Whether today's close look (15:05, retried to 17:05) is still to come after 15:00.
const closeWaiting = (view, day) => view.phase === "post" && day?.close === "waiting";

// The key times of the day guided, as steps in the big card: today's passed
// ones dimmed and the next one marked; after the close the next trading day's,
// none passed and none next. In the session the close (15:05) is always still
// to come: the session ends at 15:00.
function timesHtml(view, day) {
  if (view.phase === "unknown") return '<p class="wb-cap mode-times">交易日历缺失，工作台不会到点看盘。</p>';
  const waiting = closeWaiting(view, day);
  const ahead = isAhead(view) && !waiting;
  const now = view.phase === "mid" ? CLOCK.format(new Date(view.servedAt)) : null;
  const passed = (time) => !ahead && (waiting ? time !== KEY_STEPS.at(-1)[0] : now !== null && time <= now);
  const next = ahead ? null : KEY_STEPS.find(([time]) => !passed(time))?.[0] ?? null;
  const items = KEY_STEPS.map(([time, label]) => (passed(time) ? `<li class="is-done">${esc(label)}</li>`
    : time === next ? `<li class="is-next" aria-current="step">${esc(label)}</li>` : `<li>${esc(label)}</li>`)).join("");
  return `<div class="mode-times"><span>${ahead ? "下一个交易日到点看" : "今天到点看"}</span><ol class="mode-steps">${items}</ol></div>`;
}

// Without a plan the big name is the market's mode as the looks give it:
// today's own judgment, or the one carried in from an earlier day, said as
// that, and after the close as where the next trading day starts. No budgets,
// nothing to give up.
function unplannedHero(view, day) {
  const market = view.market;
  const ahead = isAhead(view);
  const unknown = view.phase === "unknown";
  const modes = Object.entries(MODE_NAMES).map(([id, name]) => ({ id, name }));
  const hero = (name, line, current, split) =>
    `<section class="mode-hero" aria-live="polite"><h1 class="mode-name">${esc(name)}</h1><p class="mode-say">${esc(line)}</p>${bookLine(name)}` +
    `<div class="mode-rail" role="list" aria-label="${RAIL_LABEL}">${railHtml(modes, { current, split, budgets: false })}</div>${timesHtml(view, day)}</section>`;
  if (!market) return hero("还没判定", unknown ? "还没有判定过的模式。" : `还没有判定过的模式。${ahead ? "下一个交易日 " : ""}9:25 看竞价，10:00 起到点判。`, null, null);
  const name = market.stage ?? modeName(market.mode);
  const when = `${market.keyTime === "15:00" ? "15:00 收盘" : CLOCK.format(new Date(market.since))}`;
  const then = unknown ? "" : closeWaiting(view, day) ? "收盘那次 15:05 看完，才定下一个交易日从哪个模式开始。"
    : ahead ? "下一个交易日开盘按它看。" : "10:00、11:30、14:30 到点再看。";
  const line = market.carried
    ? `沿用 ${monthDay(market.date)} ${when} 的判定：${name}。${then}`
    : ahead
      ? `${when} 判定是${name}${market.because ? `：${market.because}` : "。"}${then}`
      : `${when} 市场判定是${name}${market.because ? `：${market.because}` : "。"}`;
  return hero(name, line, market.mode, splitStage(market.stage) ? market.stage : null);
}

/** 刷新, with when the market was last looked at, or why it cannot be pressed now. */
export function refreshHtml(day, { refreshing = false } = {}) {
  const refresh = day?.refresh;
  if (!refresh) return "";
  const fixed = !refresh.can || refreshing || refresh.running;
  const cap = refreshing || refresh.running ? "正在看…" : refresh.can ? (refresh.lastAt ? `上次看 ${CLOCK.format(new Date(refresh.lastAt))}` : "今天还没看过") : refresh.why ?? "";
  return `<div class="mode-refresh"><button type="button" class="wb-btn" data-plan="refresh"${off(fixed)}>刷新</button>${cap ? `<span class="wb-cap">${esc(cap)}</span>` : ""}</div>`;
}

// What to watch: the latest look's checks, which the key looks judge by
// (today's, else the close the day opened from), and the key times to come.
function watchHtml(view, day, { looksFailed = false, folds = new Set() } = {}) {
  const title = `<h2>${view.phase === "mid" ? "盘中盯这几条" : "开盘以后盯这几条"}</h2>`;
  const head = `<header>${title}</header>`;
  const more = '<a class="mode-more" href="#review">每次看盘的数和判断<span>在复盘栏</span></a>' +
    '<p class="wb-cap">只描述市场和你的打法定义，不是买卖建议。</p>';
  if (!day) return `<section class="mode-guide">${head}<p class="wb-empty">${looksFailed ? "看盘记录这次没读到，稍后再试。" : "正在读取看盘记录。"}</p></section>`;
  const stale = looksFailed ? '<p class="wb-warn"><span>看盘记录这次没读到，下面是上一次读到的。</span></p>' : "";
  // From 9:25 until the first look at the whole market, the auction is the day's only fresh figure.
  const auction = day.auction && !day.board ? `<p class="mode-auction">${esc(`9:25 竞价：${auctionSummary(day.auction)}`)}</p>` : "";
  const look = day.board ?? day.previous ?? null;
  const reading = look?.snapshot?.reading;
  if (!reading) return `<section class="mode-guide">${head}${stale}${auction}<p class="wb-empty">还没有看盘记录，9:25 以后才有可盯的数。</p>${more}</section>`;
  const at = new Date(look.at);
  // The look's judgment (with the mode in force), else its reading.
  const seen = look.judged?.stage ?? reading.stage;
  const stamp = `${look.date === view.date ? "" : `${monthDay(look.date)} `}${Number.isFinite(at.getTime()) ? CLOCK.format(at) : ""} 的数，${seen ? `看像${seen}` : "看不出是哪一段"}`;
  const rows = (reading.signals ?? []).map((signal) =>
    `<li><span>${esc(signal.text)}</span><b class="mode-mark${signal.met === true ? " is-met" : ""}">${MARK[signal.met] ?? MARK.null}</b></li>`).join("");
  const notes = (reading.notes ?? []).map((note) => `<p class="wb-cap">${esc(note)}</p>`).join("");
  const how = foldHtml("how", "mode-how", "到点怎么判",
    '<p class="wb-cap">到点时按这几条判：前三条有一条够线算亏钱效应，最高板低于前 4 天算高标回落。</p>' + notes + `<p class="wb-cap">${esc(SWING_NOTE)}</p>`, folds);
  return `<section class="mode-guide"><header>${title}<span class="wb-cap">${esc(stamp)}</span></header>${stale}${auction}<ul class="mode-watch">${rows}</ul>` +
    how + more + "</section>";
}

// Without a plan: which playbooks the mode allows, each written out from its
// definition (playbook-defs.mjs): what it looks for, how the engine buys and
// sells it, the order among a day's signals, and how it differs from the book.
const RULES_HEAD = [
  "信号日是收盘后算出信号的那天，买在它的下一个交易日：指导哪天，信号日就是那天的前一个交易日。",
  "信号只从沪深主板、不是 ST 的股票里出；条件里的跌停、涨停家数也只数这些（刚上市 5 天内的不算）。",
];
const RULES_FOOT = "开盘涨停买不进就不买；开盘跌停卖不掉，就顺延到下一个交易日。均线和离高点按复权收盘价算，含信号日；那些天里停过牌、或上市不满那么多天的票，算不出来就不出信号。";
const DEFS_CAVEAT = "这是打法定义，不是买卖建议：定义还没检验过；账本建起来以后，新打法先观察、不给预算。";

function ruleHtml(playbook, folds) {
  const look = conditionLines(playbook.when, playbook.params).map((line) => `<li>${esc(line)}</li>`).join("");
  const buy = [buyRuleText(playbook.entry), priorityText(playbook.priority)].filter(Boolean).join("。");
  // The definition's own note, then what it leaves out against the book; either may be missing.
  const book = [["定义自带", playbook.notes], ["对照原书", playbook.book]].filter(([, words]) => typeof words === "string" && words)
    .map(([label, words]) => `<p>${label}：${esc(words)}</p>`).join("");
  return foldHtml(`rule:${playbook.id}`, "mode-rule",
    `<strong>${esc(playbook.title)}</strong><small>${esc(`允许：${playbook.modes.map(modeName).join("、")}`)}</small>`,
    `<dl><dt>看什么</dt><dd><ul>${look}</ul></dd><dt>怎么买</dt><dd>${esc(buy)}</dd><dt>怎么卖</dt><dd>${esc(sellRuleText(playbook.exit))}</dd></dl>` +
    (book ? `<div class="mode-rule-book"><b>和书里不一样的地方</b>${book}</div>` : ""), folds);
}

function allowedHtml(view, folds) {
  const { market, defs } = view;
  if (!market?.mode || !defs) return "";
  const label = splitStage(market.stage) ? `${market.stage}（用「${modeName(market.mode)}」那一行）` : modeName(market.mode);
  if (defs.problem && !defs.playbooks.length) return `<section class="mode-guide"><h2>这个模式下的打法</h2><p class="wb-cap">${esc(defs.problem)}</p></section>`;
  const allowed = defs.playbooks.filter((playbook) => playbook.modes.includes(market.mode));
  // Some definitions could not be read: what is said is about the ones that could.
  const where = defs.problem ? "读得出来的打法定义里" : "打法定义里";
  const caveat = (defs.problem ? `<p class="wb-cap">${esc(defs.problem)}</p>` : "") + `<p class="wb-cap">${DEFS_CAVEAT}</p>`;
  if (!allowed.length)
    return `<section class="mode-guide"><h2>这个模式下的打法</h2><p>${esc(`${where}没有一个打法允许在${label}做。`)}</p>${caveat}</section>`;
  // Each playbook one row to open; how to read the definitions folded after them; the caveat in view.
  const title = `${defs.problem ? "读得出来的定义里，" : ""}${label}时允许的打法（${allowed.length} 个）`;
  const notes = foldHtml("notes", "mode-rule-notes", "定义怎么读",
    RULES_HEAD.map((line) => `<p class="wb-cap">${line}</p>`).join("") + `<p class="wb-cap">${RULES_FOOT}</p>`, folds);
  return `<section class="mode-guide"><header><h2>${esc(title)}</h2><span class="wb-cap">不是买卖建议</span></header>` +
    `${allowed.map((playbook) => ruleHtml(playbook, folds)).join("")}${notes}${caveat}</section>`;
}

// ---- 今天的操作 ----

// The view's words put two spaces between parts ("凯撒旅业  打板  3 成"); on the page they are one wide space.
const spaced = (words) => esc(words).replace(/ {2,}/g, "　");
const isOpsView = (data) => data?.simulated === true && Array.isArray(data.rows) && typeof data.forDay === "string";
// A row's head: the name in bold, then the way and the size.
function opsHead(head) {
  const [name, ...rest] = String(head ?? "").split(/ {2,}/);
  return `<b>${esc(name)}</b>${rest.length ? `　${esc(rest.join(" "))}` : ""}`;
}
// A status's first word in bold when a space, "：" or "（" follows it ("已成交 09:51 …", "作废：…", "暂停（…）").
function opsStatus(status) {
  if (typeof status !== "string" || !status) return '<span class="ops-none">—</span>';
  const lead = /^([^\s：（，；]+)([\s：（])/.exec(status);
  if (!lead) return spaced(status);
  const rest = status.slice(lead[1].length);
  return `<b>${esc(lead[1])}</b>${/^\s/.test(rest) ? `　${spaced(rest.trimStart())}` : spaced(rest)}`;
}
// What a row says opened: where it is done, what it waits for, what voids it, how it is sold, why, and as what.
function opsDetail(row) {
  const { detail } = row;
  const name = String(row.head ?? "").split(/ {2,}/)[0];
  const item = (label, body) => (body ? `<dt>${label}</dt><dd>${body}</dd>` : "");
  const list = (items) => (Array.isArray(items) && items.length ? items.map(esc).join("；") : "");
  const why = (Array.isArray(detail.why) ? detail.why : []).map(({ text, refs }) =>
    esc(text) + (Array.isArray(refs) ? refs.map((ref) => `<span class="ops-ref">${esc(ref)}</span>`).join("") : "")).join("；");
  let identity = "";
  if (detail.identity) {
    identity = `${esc(name)}${detail.line ? `在"${esc(detail.line)}"里` : ""}看成<b>${esc(detail.identity)}</b>`;
    // Said only when the owner set one: the same, or why not.
    if (detail.ownerDiffers) identity += `；和你定的不一样：${esc(detail.ownerDiffers)}`;
    else if (detail.ownerSame === true) identity += "，和你定的一样";
  }
  return '<dl class="ops-detail">' +
    item("只在这些模式做", Array.isArray(detail.modes) && detail.modes.length ? esc(detail.modes.join("、")) : "") +
    item("还要满足", list(detail.require)) + item("作废条件", list(detail.voidIf)) +
    item(row.kind === "hold" ? "怎么卖" : "买到以后怎么卖", list(detail.exits)) + item("为什么", why) + item("身份", identity) + "</dl>";
}

function opsRow(row, { armed, sending, open }) {
  const [tag, tone] = Object.hasOwn(OPS_TAGS, row.kind) ? OPS_TAGS[row.kind] : ["", ""];
  const entry = esc(row.entryId);
  const opened = Boolean(row.detail) && open === row.entryId;
  const head = row.detail
    ? `<button type="button" class="ops-open" data-op="open" data-entry="${entry}" aria-expanded="${opened}">${opsHead(row.head)}</button>`
    : `<span class="ops-head">${opsHead(row.head)}</span>`;
  const sub = row.sub ? `<small>${spaced(row.sub)}</small>` : "";
  const isArmed = armed === `void:${row.entryId}`;
  const act = row.canVoid
    ? `<button type="button" class="pa-act ops-void${isArmed ? " is-armed" : ""}" data-op="void" data-entry="${entry}"${off(sending)}>${isArmed ? CONFIRM_VOID : "作废"}</button>`
    : "";
  return `<div class="ops-row${opened ? " is-open" : ""}" role="listitem"><span class="ops-tag ${tone}">${tag}</span>` +
    `<div class="ops-what">${head}${sub}</div><div class="ops-status">${opsStatus(row.status)}</div><div class="ops-act">${act}</div>` +
    `${opened ? opsDetail(row) : ""}</div>`;
}

/**
 * 今天的操作 (design §7.10) from GET /api/plan: the paper account's plan for
 * today, after the close the next trading day's. `armed` is the void waiting
 * for its second click ("void:<entryId>" or "void-all"); `sending` while a
 * write is out; `failed` when the last read got nothing; `open` the entry
 * opened. The line under the block is always there.
 */
export function planBlockHtml(view, { armed = null, sending = false, failed = false, open = null } = {}) {
  const note = (how) => `<p class="wb-cap ops-note">${esc(typeof view?.note === "string" && view.note ? view.note : OPS_NOTE)}${how ? esc(OPS_HOW) : ""}</p>`;
  if (!isOpsView(view)) {
    const said = failed ? "今天的操作暂时读不出来，稍后再试。" : "正在读取今天的操作。";
    return `<div class="mode-ops"><section class="ops-box" aria-label="今天的操作"><p class="wb-empty">${said}</p></section>${note(false)}</div>`;
  }
  const title = `${view.forDay}的操作`;
  const made = ["模拟账户", view.made].filter(Boolean).join(" · ");
  const trialDay = Number.isInteger(view.trialDay) ? ` 第 ${view.trialDay} 天` : "";
  const trial = view.trial ? `<span class="ops-trial" title="头三个交易日是试运行">试运行${trialDay}</span>` : "";
  const canVoidAll = view.rows.some((row) => row.kind === "buy" && row.canVoid);
  const voidAll = canVoidAll
    ? `<button type="button" class="wb-btn plain ops-void-all${armed === "void-all" ? " is-armed" : ""}" data-op="void-all"${off(sending)}>${armed === "void-all" ? CONFIRM_VOID_ALL : "整份作废"}</button>`
    : "";
  // 停手, or 恢复 while stopped; neither when the account could not be read.
  const stop = view.stopped === true ? `<button type="button" class="pa-act" data-op="resume"${off(sending)}>恢复</button>`
    : view.stopped === false ? `<button type="button" class="pa-act" data-op="stop"${off(sending)}>停手</button>` : "";
  const stale = failed ? '<p class="wb-warn"><span>今天的操作这次没读到，下面是上一次读到的。</span></p>' : "";
  const head = `<header class="ops-top"><div class="ops-title"><h2>${esc(title)}</h2><span class="wb-cap">${esc(made)}</span>${trial}</div>` +
    `<div class="ops-acts">${voidAll}${stop}</div></header>`;
  const stance = view.stance ? `<p class="ops-stance"><b>${esc(view.stance.act)}。</b>${esc(view.stance.why)}</p>` : "";
  const body = view.rows.length
    ? `<div class="ops-rows" role="list">${view.rows.map((row) => opsRow(row, { armed, sending, open })).join("")}</div>`
    : `<p class="ops-empty">${esc(view.none ?? `${view.forDay}没有预案`)}</p>`;
  return `<div class="mode-ops"><section class="ops-box" aria-label="${esc(title)}">${head}${stale}${stance}${body}</section>${note(view.rows.length > 0)}</div>`;
}

/**
 * The mode page: guidance for the day ahead. `quotes` are the signals'
 * prices from GET /api/mode/signals; `day` is today's looks (GET
 * /api/mode/looks/:date); `sending` fixes everything while a write is on its
 * way; `confirming` is the first click on 放弃计划; `refreshing` while 刷新
 * is on its way; `ops` is 今天的操作 ({ view, armed, sending, failed, open },
 * planBlockHtml's), drawn under the big card when given.
 */
export function modePageHtml(view, { quotes = [], sending = false, failed = false, confirming = false, day = null, looksFailed = false, refreshing = false, folds = [], ops = null } = {}) {
  if (!view) return failed ? '<p class="wb-warn"><span>模式暂时读不到，工作台的服务可能没在运行。</span></p>' : '<p class="wb-empty">正在读取模式。</p>';
  const stale = failed ? '<p class="wb-warn"><span>模式这次没读到，下面是上一次读到的。</span></p>' : "";
  const opened = new Set(folds);
  // The day guided and 刷新 on one line, above the big card.
  const head = `<div class="mode-top"><p class="mode-for">${esc(guidedDay(view))}</p>${refreshHtml(day, { refreshing })}</div>`;
  // What to watch, above the plan's own parts.
  const guide = watchHtml(view, day, { looksFailed, folds: opened });
  // 今天的操作, under the big card and before the playbooks the mode allows.
  const operations = ops ? planBlockHtml(ops.view, ops) : "";
  const { plan } = view;
  if (!plan) {
    const tools = allowedHtml(view, opened) + emptyPage(view, sending, opened);
    return stale + head + unplannedHero(view, day) + operations +
      `<div class="mode-columns">${guide}<div class="mode-tools">${tools}</div></div>`;
  }

  const givenUp = plan.abandoned;
  const shown = plan.current;
  const trail = plan.corrections.length ? `今天的变化：${[`盘前预案 ${modeName(plan.base)}`, ...plan.corrections.map((item) => `${item.clock} ${stepWords(item)}`)].join(" → ")}` : "";
  const notes = [
    trail,
    plan.canCorrect ? "" : plan.whyNot,
    plan.damaged > 0 ? `纠错记录里有 ${plan.damaged} 行读不出来，这里按读得出来的算。` : "",
  ].filter(Boolean).map((line) => `<p class="wb-cap">${esc(line)}</p>`).join("");
  const rail = railHtml(plan.modes, { current: givenUp ? null : shown, base: plan.base, split: plan.status === "market" && splitStage(view.market?.stage) ? view.market.stage : null });
  const hero = `<section class="mode-hero" aria-live="polite"><h1 class="mode-name">${esc(shownName(view))}</h1><p class="mode-say">${esc(say(view))}</p>${bookLine(shownName(view))}` +
    `<div class="mode-rail" role="list" aria-label="${RAIL_LABEL}">${rail}</div>${timesHtml(view, day)}` +
    `<div class="mode-acts">${abandonControls(plan, { sending, confirming })}</div>${notes}</section>`;

  const playbooks = givenUp ? '<p class="wb-empty">计划已放弃，今天不给任何打法预算。</p>' : playbookRows(plan, shown);
  const signals = plan.signals.length
    ? `${signalRows(plan, shown, givenUp, quotes)}<p class="wb-cap">每个打法只按排在最前面的几个信号买，这里列的是全部。</p>`
    : '<p class="wb-empty">这一天没有信号。</p>';
  const changes = plan.changes.length
    ? `<ol class="mode-changes">${plan.changes.map((item) => `<li><time class="n">${esc(monthDay(item.date))}</time><div><b>${esc(item.head)}</b>${esc(item.text)}</div></li>`).join("")}</ol>`
    : '<p class="wb-empty">账本里还没有改动。</p>';
  return `${stale}${head}${hero}${operations}${guide}<div class="wb-two"><section><h2>这个模式下做什么</h2>${playbooks}` +
    `<h2>${plan.isToday ? "今日信号" : `${esc(monthDay(plan.date))} 的信号`}</h2>${signals}</section>` +
    `<aside><h2>系统最近的变化</h2>${changes}<a class="mode-more" href="#evolution/changes">全部改动和检验<span>在进化页</span></a></aside></div>`;
}

/**
 * The state behind the chip and the page. start() begins following the mode
 * (every 20 s, for as long as the workbench is open: the chip is on every
 * tab); setActive(true) also follows the signals' prices while the mode tab is
 * on screen. `onCorrected` is told after a correction or a drill switch took,
 * so the other tabs can read again. `timers` is { setTimeout, clearTimeout }.
 */
export function createModeUI({ onChange, toast, getToken, onCorrected = () => {}, newOpId = () => crypto.randomUUID(), timers = globalThis }) {
  // `folds`: the page's folds the user opened, kept open when it is drawn again (every few seconds).
  const state = { view: null, failed: false, open: false, sending: false, confirming: false, active: false, quotes: [],
    day: null, looksFailed: false, refreshing: false, folds: new Set() };
  let modeTimer, signalsTimer, looksTimer, looksId = 0;
  // 今天的操作: the last good read, whether the last read failed, the void waiting for its
  // second click, a write out, the entry opened.
  const ops = { view: null, failed: false, armed: null, sending: false, open: null };
  let planTimer, planReadId = 0, planReading = null;
  // The opId of each write on the block ("stop", "void:<date>:<entryId>", "void-all:<date>") with
  // the first read that forgets it (`from`): kept for a retry after no answer, until a read made
  // after that lands. A click after the owner has seen the block again is a new decision.
  const planOps = new Map();
  // A correction that got no answer keeps its opId, so sending it again cannot record it twice.
  let unanswered = null;

  function take(view) {
    state.view = view;
    // Nothing left to confirm once the plan cannot be given up.
    if (!view?.plan?.canCorrect || view.plan.abandoned) state.confirming = false;
  }
  // After a read: a redraw that fails is reported and the reading goes on,
  // or the chip would stop following the mode for good.
  function redraw() {
    try {
      onChange();
    } catch (error) {
      console.error(error);
    }
  }
  // What the chip and the page are drawn from, apart from when it was served.
  const shown = () => JSON.stringify([state.failed, { ...state.view, servedAt: null }]);
  async function readMode() {
    timers.clearTimeout(modeTimer);
    const before = shown();
    try {
      take(await readJson("/api/mode"));
      state.failed = false;
      // On screen with no looks read yet (the view had not come): read them now.
      if (state.active && !state.day && !state.looksFailed) readLooks();
    } catch {
      state.failed = true; // what was shown stays
    }
    // Nothing new, nothing redrawn: the owner may be in the middle of a form.
    if (shown() !== before) redraw();
    modeTimer = timers.setTimeout(readMode, MODE_MS);
  }
  async function readSignals() {
    timers.clearTimeout(signalsTimer);
    if (!state.active) return;
    try {
      const data = await readJson("/api/mode/signals");
      if (Array.isArray(data?.signals)) state.quotes = data.signals;
    } catch { /* the last prices stay */ }
    if (!state.active) return;
    redraw();
    signalsTimer = timers.setTimeout(readSignals, state.view?.phase === "mid" ? SIGNALS_MS : SIGNALS_IDLE_MS);
  }

  // Today's looks, again every 20 s (5 s while a look is under way).
  async function readLooks() {
    timers.clearTimeout(looksTimer);
    if (!state.active) return;
    const date = state.view?.date;
    if (!date) return;
    const id = ++looksId;
    try {
      const data = await readJson(`/api/mode/looks/${encodeURIComponent(date)}`);
      if (id !== looksId) return;
      if (data && typeof data === "object" && data.date === date) {
        state.day = data;
        state.looksFailed = false;
      }
    } catch {
      if (id !== looksId) return;
      state.looksFailed = true; // the last answer stays
    }
    if (!state.active) return;
    redraw();
    looksTimer = timers.setTimeout(readLooks, state.day?.refresh?.running ? RUNNING_MS : LOOKS_MS);
  }
  // 今天的操作, read while the tab is on screen and the browser tab is visible.
  function schedulePlan() {
    timers.clearTimeout(planTimer);
    if (state.active && !document.hidden) planTimer = timers.setTimeout(readPlan, state.view?.phase === "mid" ? PLAN_MS : PLAN_IDLE_MS);
  }
  const opsShown = () => JSON.stringify([ops.failed, ops.view]);
  async function readPlan() {
    timers.clearTimeout(planTimer);
    if (!state.active || document.hidden) return;
    // A new read aborts the one it replaces (a poll still out when a write's follow-up or
    // showing the page again starts one); leaving the tab aborts it too.
    const id = ++planReadId;
    planReading?.abort();
    const controller = (planReading = new AbortController());
    const before = opsShown();
    let data = null;
    try {
      data = await readJson("/api/plan", { signal: controller.signal });
      if (!isOpsView(data)) data = null;
    } catch { /* counted as a failed read below */ }
    if (id !== planReadId) return;
    planReading = null;
    if (data) {
      ops.view = data;
      for (const [key, op] of planOps) if (id >= op.from) planOps.delete(key);
      const row = (entryId) => data.rows.find((item) => item.entryId === entryId);
      if (ops.open !== null && !row(ops.open)?.detail) ops.open = null;
      const armedRow = ops.armed?.startsWith("void:") ? row(ops.armed.slice(5)) : null;
      if ((ops.armed === "void-all" && !data.rows.some((item) => item.kind === "buy" && item.canVoid)) || (armedRow !== null && !armedRow?.canVoid))
        ops.armed = null;
    }
    ops.failed = !data; // what was shown stays
    if (!state.active) return;
    if (opsShown() !== before) redraw();
    schedulePlan();
  }
  // A write on the block under its opId. No answer keeps the opId for a retry;
  // any answer ends it: a refusal is said, a success too (one the server
  // already had says so instead), and the block is read again.
  async function writeOp(key, path, extra, confirmation) {
    const opId = planOps.get(key)?.opId ?? newOpId();
    planOps.set(key, { opId, from: Infinity }); // no read forgets it while it is out
    ops.sending = true;
    onChange();
    let result = null;
    try {
      result = await writeJson("POST", path, { opId, ...extra }, { getToken });
    } catch {
      result = null;
    }
    ops.sending = false;
    if (!result) {
      planOps.set(key, { opId, from: planReadId + 1 });
      toast(OPS_NO_ANSWER);
      onChange();
      return;
    }
    planOps.delete(key);
    if (!result.ok) toast(result.message ?? OPS_NOT_DONE);
    else toast(result.data?.duplicate === true ? DONE_BEFORE : confirmation);
    onChange();
    readPlan();
  }
  // A click on the block (its own data-op, apart from the page's data-plan): 作废 and
  // 整份作废 ask once more, 停手 goes at once, a row opens and closes.
  function operate(action, entryId, key, detail) {
    if (action === "open") {
      if (detail > 1) return;
      ops.open = ops.open === entryId ? null : entryId;
      onChange();
      return;
    }
    const view = ops.view;
    if (ops.sending || !view) return;
    // A double-click's second click is not a second operation; a key press (detail 0) is one.
    if (action === "stop" || action === "resume") {
      if (detail > 1) return;
      if (action === "stop") writeOp("stop", "/api/paper/stop", {}, "停手了：不开新仓，手里的照卖法走。");
      else writeOp("resume", "/api/paper/resume", {}, "恢复了。");
      return;
    }
    const can = action === "void-all"
      ? view.rows.some((row) => row.kind === "buy" && row.canVoid)
      : view.rows.some((row) => row.entryId === entryId && row.canVoid);
    if (!can || !key) return;
    if (ops.armed !== key) {
      ops.armed = key;
      onChange();
      return;
    }
    // A double-click's second click is not a confirmation.
    if (detail > 1) return;
    ops.armed = null;
    if (action === "void") writeOp(`void:${view.date}:${entryId}`, "/api/plan/entries/void", { date: view.date, entryId }, "作废了这一条。");
    else writeOp(`void-all:${view.date}`, "/api/plan/void", { date: view.date }, "整份作废了：这一版的买都不做了。");
  }

  // 刷新: a look now. What it got is read with the day; a refusal is said aloud.
  async function refresh() {
    if (state.refreshing || !state.day?.refresh?.can) return;
    state.refreshing = true;
    onChange();
    let answer = null;
    try {
      answer = await writeJson("POST", "/api/mode/looks", {}, { getToken, timeoutMs: REFRESH_TIMEOUT_MS });
    } catch { /* said below */ }
    state.refreshing = false;
    if (!answer) toast("没连上工作台，这次没有刷新。");
    else if (!answer.ok) toast(answer.message ?? "这次没有刷新。");
    else if (answer.data?.status === "nothing" && answer.data.message) toast(answer.data.message);
    onChange();
    readLooks();
  }

  // The owner's one correction, sent after the second click.
  async function abandon() {
    const plan = state.view?.plan;
    state.confirming = false;
    if (!plan?.canCorrect || plan.abandoned) return;
    // Kept for a retry of the same day only: a new day is a new operation.
    const key = `abandon:${plan.date}`;
    if (unanswered?.key !== key) unanswered = { key, opId: newOpId() };
    const body = { opId: unanswered.opId, action: "abandon" };
    state.sending = true;
    onChange();
    let answer;
    try {
      answer = await writeJson("POST", "/api/mode/corrections", body, { getToken });
    } catch {
      state.sending = false;
      toast("没连上工作台，这次纠错没有记上，再点一次。");
      onChange();
      return;
    }
    state.sending = false;
    unanswered = null;
    if (answer.ok && answer.data?.view) {
      take(answer.data.view);
      state.open = false;
      onChange();
      onCorrected();
      return;
    }
    toast(answer.message ?? "这次纠错没有记上。");
    onChange();
    readMode();
  }
  // The first click on 放弃计划 asks once more: it cannot be taken back today.
  function ask() {
    const plan = state.view?.plan;
    if (!plan?.canCorrect || plan.abandoned) return;
    state.confirming = true;
    onChange();
  }
  async function setDrill(on) {
    state.sending = true;
    onChange();
    let answer = null;
    try {
      answer = await writeJson("PUT", "/api/mode/drill", { on }, { getToken });
    } catch { /* said below */ }
    state.sending = false;
    if (answer?.ok && answer.data) {
      take(answer.data);
      state.confirming = false;
      state.quotes = [];
      onChange();
      onCorrected();
      if (state.active) readSignals();
      return;
    }
    toast(answer?.message ?? "没连上工作台，演练没有切换。");
    onChange();
  }

  document.addEventListener("click", (event) => {
    const opEl = event.target?.closest?.("[data-op]");
    const opAction = opEl && !opEl.disabled && state.active ? opEl.dataset.op : null;
    const opKey = opAction === "void" ? `void:${opEl.dataset.entry}` : opAction === "void-all" ? "void-all" : null;
    // Any click but the confirming one puts a waiting 作废 back.
    if (ops.armed !== null && opKey !== ops.armed) {
      ops.armed = null;
      onChange();
    }
    if (opAction) operate(opAction, opEl.dataset.entry ?? null, opKey, event.detail ?? 1);
    const el = event.target?.closest?.("[data-plan]");
    const action = el?.dataset.plan;
    if (!action) {
      // A click anywhere else closes the open chip, and takes back a first click in it.
      if (state.open && !event.target?.closest?.('.wb-pop, [data-plan="chip"]')) {
        state.open = false;
        state.confirming = false;
        onChange();
      }
      return;
    }
    if (action === "chip") {
      state.open = !state.open;
      if (!state.open) state.confirming = false;
      onChange();
      return;
    }
    // A double-click's second click is not a second correction.
    if (event.detail > 1 || state.sending) return;
    if (action === "abandon") ask();
    else if (action === "abandon-confirm") abandon();
    else if (action === "abandon-cancel") {
      state.confirming = false;
      onChange();
    } else if (action === "drill-on" || action === "drill-off") setDrill(action === "drill-on");
    else if (action === "refresh") refresh();
  });
  // <details> toggles do not bubble, so this listens while capturing; only the mode page's folds count.
  document.addEventListener("toggle", (event) => {
    const el = event.target;
    if (!el?.matches?.("[data-fold]") || !el.closest?.(".mode-guide, .mode-none")) return;
    if (el.open) state.folds.add(el.dataset.fold);
    else state.folds.delete(el.dataset.fold);
  }, true);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) timers.clearTimeout(planTimer);
    else readPlan();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !(state.open || state.confirming || ops.armed !== null)) return;
    state.open = false;
    state.confirming = false;
    ops.armed = null;
    onChange();
  });

  return {
    start: readMode,
    chip: () => chipHtml(state.view, state),
    stage: () => shownStage(state.view),
    banner: () => drillBannerHtml(state.view),
    holdingsNote: () => holdingsNoteHtml(state.view),
    render: () => modePageHtml(state.view, { ...state, folds: [...state.folds], ops: { ...ops } }),
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      ops.armed = null;
      if (active) {
        readSignals();
        readLooks();
        readPlan();
        return;
      }
      timers.clearTimeout(signalsTimer);
      timers.clearTimeout(looksTimer);
      timers.clearTimeout(planTimer);
      looksId++;
      planReadId++;
      planReading?.abort();
      planReading = null;
      state.confirming = false;
    },
  };
}

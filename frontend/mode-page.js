// The mode tab, and what goes with it on every tab: the chip in the top bar
// (the mode in force; opened, it offers the seven modes, 放弃计划 and
// 回到盘前预案, so a correction is two clicks from anywhere), the banner while a
// drill is on, and the line the holdings tab shows when today gives no budget.
// The markup is built by the four pure functions below from the server's view
// (GET /api/mode); createModeUI holds the state, reads and writes.
import { esc, readJson, writeJson } from "./page-io.js";
import { cycleHtml, observedHtml } from "./cycle-view.js";
import { conditionText, entryRuleText, exitRuleText, modeName, reasonText, shareText, signalNote } from "./mode-words.js";

const MODE_MS = 20000;
const SIGNALS_MS = 15000;
const SIGNALS_IDLE_MS = 60000;
// 观察到的市场 is read every 30 s in the session (its pools change once a minute), every 5 minutes otherwise.
const CYCLE_MS = 30000;
const CYCLE_IDLE_MS = 300000;
// With nothing to show yet, a failed read is tried again soon.
const CYCLE_RETRY_MS = 15000;
// A bar is full at the largest share a playbook can get (the engine's cap).
const FULL_SHARE = 0.25;
const COUNT = ["零", "一", "两", "三", "四", "五", "六", "七", "八", "九"];
const STATUS = { preview: "盘前预案", "on-plan": "按预案", corrected: "已纠错" };
const OFF_LABEL = { paused: "停用", observing: "观察" };
const NOT_BUILT = "进化账本还没有建立，所以这里没有真实的模式和预算。";
const HOW_TO_BUILD =
  "账本要先给尺子签字，再在命令行跑 init，之后每个交易日收盘后跑一次 daily；步骤在 packages/README.md 的 E3 一节和 docs/evolution-runbook.md。" +
  "建好以后，启动工作台时把环境变量 LUNHUI_EVOLUTION_STORE 指到账本所在的目录。";
const HOLDINGS_NOTE = "系统今天不新开仓。手里的几只照各自的卖出规则走。";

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
const correctionWords = ({ action, from, to }) =>
  action === "abandon" ? "放弃计划" : action === "restore" ? "回到盘前预案" : from === null ? `改回${modeName(to)}` : `${modeName(from)}改成${modeName(to)}`;

/**
 * The chip in the top bar; `open` adds the panel under it. The panel's buttons
 * carry data-plan-at="chip", which tells each from the same control on the
 * mode page: the shell finds a button again by its data attributes when it
 * puts keyboard focus back after a redraw.
 */
export function chipHtml(view, { open = false, sending = false, failed = false } = {}) {
  if (!view) return `<span class="wb-chip is-off">${failed ? "模式读不到" : "模式读取中"}</span>`;
  const { plan } = view;
  if (!plan) return '<a class="wb-chip is-off" href="#mode">没有预案</a>';
  const button = `<button type="button" class="wb-chip${plan.abandoned ? " is-gone" : ""}" data-plan="chip" aria-haspopup="dialog" aria-expanded="${open ? "true" : "false"}">` +
    `<b>${esc(modeName(plan.current))}</b><small>${STATUS[plan.status] ?? ""}</small></button>`;
  if (!open) return button;
  const fixed = !plan.canCorrect || sending;
  const modes = plan.modes.map((mode) => {
    const current = !plan.abandoned && mode.id === plan.current;
    return `<button type="button" data-plan-at="chip" data-plan="pick" data-plan-mode="${esc(mode.id)}" aria-pressed="${current ? "true" : "false"}"${off(fixed || current)}>${esc(mode.name)}</button>`;
  }).join("");
  const why = plan.canCorrect
    ? `盘前预案是${esc(modeName(plan.base))}。点一个模式立刻切换。`
    : `${esc(plan.whyNot)}${plan.canPreview ? '<a href="#mode">去模式页预演</a>' : ""}`;
  return `${button}<div class="wb-pop" role="dialog" aria-label="切换模式"><p class="wb-cap">${why}</p><div class="pop-modes">${modes}</div>` +
    `<div class="pop-acts"><button type="button" class="wb-btn" data-plan-at="chip" data-plan="abandon"${off(fixed || plan.abandoned)}>放弃计划</button>` +
    `<button type="button" class="wb-btn plain" data-plan-at="chip" data-plan="restore"${off(fixed || plan.status === "on-plan")}>回到盘前预案</button></div></div>`;
}

/** The line across every tab while a drill is on; nothing otherwise. */
export function drillBannerHtml(view) {
  return view?.source === "drill"
    ? '<p class="wb-drill"><span>合成演练，数字不是结果。这里的纠错随时能试，不会留下记录。</span><button type="button" data-plan="drill-off">结束演练</button></p>'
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
function say(view, shown, rehearsing) {
  const { plan } = view;
  if (rehearsing) return `预演：如果是${modeName(shown)}，${does(plan, shown)}。不留记录。`;
  const watched = plan.playbooks.length;
  const row = (id) => (plan.allObserving ? `${count(watched)}个打法都还在观察，哪个模式下都没有预算，切换模式不会改变什么。` : `${modeName(id)}模式下${does(plan, id)}。`);
  const last = plan.corrections.at(-1);
  if (plan.status === "preview") return `${plan.isToday ? "今天" : `${monthDay(plan.date)} `}的盘前预案是${modeName(plan.base)}。${row(plan.base)}`;
  if (plan.abandoned) return `${last.clock} 你放弃了今天的计划。今天不再新增，信号照常记账。`;
  if (plan.status === "corrected") {
    const then = plan.allObserving ? row(plan.current) : `这个模式下${does(plan, plan.current)}${budgetOf(plan, plan.current) ? "" : "，今天不再新增"}。`;
    return `${last.clock} 你把模式切到了${modeName(plan.current)}。${then}`;
  }
  if (last) return `${last.clock} 你回到了盘前预案。${row(plan.base)}`;
  // A drill can be corrected at any hour, so it reads as a session under way.
  return `${view.source === "drill" || view.phase === "mid" ? "按盘前预案在跑。" : "今天一直按盘前预案在跑。"}${row(plan.base)}`;
}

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

function emptyPage(view, sending) {
  const { problem } = view;
  const notBuilt = problem?.code === "NO_STORE" || problem?.code === "NO_LEDGER";
  const reason = esc(problem?.message ?? "现在没有预案。");
  return `<div class="mode-none">${notBuilt ? `<p class="wb-empty">${NOT_BUILT}</p><p class="wb-cap">${reason}</p><p class="wb-cap">${HOW_TO_BUILD}</p>` : `<p class="wb-empty">${reason}</p>`}` +
    `<p><button type="button" class="wb-btn" data-plan="drill-on"${off(sending)}>看合成演练</button></p>` +
    '<p class="wb-cap">合成演练是一份造出来的账本，用来看这一页接上账本以后的样子。里面的数字和证券都是示意。</p></div>';
}

/**
 * The mode page. `preview` is the mode being rehearsed (before the plan is in
 * force, a click on the rail only shows that mode); `quotes` are the signals'
 * prices from GET /api/mode/signals; `sending` fixes everything while a write
 * is on its way.
 */
export function modePageHtml(view, { preview = null, quotes = [], sending = false, failed = false, cycle = null, cycleFailed = false } = {}) {
  if (!view) return failed ? '<p class="wb-warn"><span>模式暂时读不到，工作台的服务可能没在运行。</span></p>' : '<p class="wb-empty">正在读取模式。</p>';
  const stale = failed ? '<p class="wb-warn"><span>模式这次没读到，下面是上一次读到的。</span></p>' : "";
  // What the market looks like today, then where it sits in the cycle: real
  // figures whatever the ledger, drawn above the plan's own parts.
  const market = `<div class="wb-two cyc-two">${observedHtml(cycle, { failed: cycleFailed })}${cycleHtml(cycle, view)}</div>`;
  const { plan } = view;
  if (!plan) return stale + market + emptyPage(view, sending);

  const rehearsing = plan.canPreview && preview !== null && preview !== plan.base && Boolean(modeOf(plan, preview));
  const shown = rehearsing ? preview : plan.current;
  const givenUp = plan.abandoned && !rehearsing;
  const fixed = sending || (!plan.canCorrect && !plan.canPreview);
  const rail = plan.modes.map((mode) => {
    const current = !givenUp && mode.id === shown;
    const base = mode.id === plan.base && !current;
    return `<button type="button" aria-pressed="${current ? "true" : "false"}" class="mode-opt${current ? " is-current" : base ? " is-base" : ""}" data-plan="pick" data-plan-mode="${esc(mode.id)}"${off(fixed || current)}>` +
      `<b>${esc(mode.name)}</b><small>${base ? "盘前 " : ""}${mode.budget > 0 ? shareText(mode.budget) : "空仓"}</small></button>`;
  }).join("");
  const cannot = !plan.canCorrect || sending;
  const trail = plan.corrections.length ? `今天的纠错：${plan.corrections.map((item) => `${item.clock} ${correctionWords(item)}`).join("，")}` : "";
  const notes = [
    trail || (plan.canCorrect ? "点上面任意模式立即切换。" : ""),
    plan.canCorrect ? "" : plan.whyNot,
    plan.damaged > 0 ? `纠错记录里有 ${plan.damaged} 行读不出来，这里按读得出来的算。` : "",
  ].filter(Boolean).map((line) => `<p class="wb-cap">${esc(line)}</p>`).join("");
  const hero = `<section class="mode-hero" aria-live="polite"><h1 class="mode-name">${esc(modeName(shown))}</h1><p class="mode-say">${esc(say(view, shown, rehearsing))}</p>` +
    `<div class="mode-rail">${rail}</div><div class="mode-acts"><button type="button" class="wb-btn" data-plan="abandon"${off(cannot || plan.abandoned)}>放弃计划</button>` +
    `<button type="button" class="wb-btn plain" data-plan="restore"${off(cannot || plan.status === "on-plan")}>回到盘前预案</button>` +
    `${rehearsing ? '<button type="button" class="wb-btn plain" data-plan="end-preview">结束预演</button>' : ""}</div>${notes}</section>`;

  const playbooks = givenUp ? '<p class="wb-empty">计划已放弃，今天不给任何打法预算。</p>' : playbookRows(plan, shown);
  const signals = plan.signals.length
    ? `${signalRows(plan, shown, givenUp, quotes)}<p class="wb-cap">每个打法只按排在最前面的几个信号买，这里列的是全部。</p>`
    : '<p class="wb-empty">这一天没有信号。</p>';
  const changes = plan.changes.length
    ? `<ol class="mode-changes">${plan.changes.map((item) => `<li><time class="n">${esc(monthDay(item.date))}</time><div><b>${esc(item.head)}</b>${esc(item.text)}</div></li>`).join("")}</ol>`
    : '<p class="wb-empty">账本里还没有改动。</p>';
  return `${stale}${hero}${market}<div class="wb-two"><section><h2>这个模式下做什么</h2>${playbooks}` +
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
  const state = { view: null, failed: false, open: false, sending: false, preview: null, active: false, quotes: [], cycle: null, cycleFailed: false };
  let modeTimer, signalsTimer, cycleTimer;
  // A correction that got no answer keeps its opId, so sending it again cannot record it twice.
  let unanswered = null;

  function take(view) {
    state.view = view;
    if (!view?.plan?.canPreview) state.preview = null;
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

  async function readCycle() {
    timers.clearTimeout(cycleTimer);
    if (!state.active) return;
    try {
      const data = await readJson("/api/cycle");
      if (data && typeof data === "object" && data.reading) {
        state.cycle = data;
        state.cycleFailed = false;
      }
    } catch {
      state.cycleFailed = true; // the last answer stays
    }
    if (!state.active) return;
    redraw();
    const wait = !state.cycle && state.cycleFailed ? CYCLE_RETRY_MS : state.cycle?.phase === "mid" ? CYCLE_MS : CYCLE_IDLE_MS;
    cycleTimer = timers.setTimeout(readCycle, wait);
  }

  async function correct(action, to) {
    const plan = state.view?.plan;
    if (!plan?.canCorrect) return;
    if ((action === "restore" && plan.status === "on-plan") || (action === "abandon" && plan.abandoned)) return;
    const key = `${action}:${to ?? ""}`;
    if (unanswered?.key !== key) unanswered = { key, opId: newOpId() };
    const body = action === "switch" ? { opId: unanswered.opId, action, to } : { opId: unanswered.opId, action };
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
  function pick(id) {
    const plan = state.view?.plan;
    if (!plan || !modeOf(plan, id)) return;
    if (plan.canCorrect) {
      if (plan.abandoned || plan.current !== id) correct("switch", id);
    } else if (plan.canPreview) {
      state.preview = id === plan.base ? null : id;
      onChange();
    }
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
      state.preview = null;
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
    const el = event.target?.closest?.("[data-plan]");
    const action = el?.dataset.plan;
    if (!action) {
      // A click anywhere else closes the open chip.
      if (state.open && !event.target?.closest?.('.wb-pop, [data-plan="chip"]')) {
        state.open = false;
        onChange();
      }
      return;
    }
    if (action === "chip") {
      state.open = !state.open;
      onChange();
      return;
    }
    // A double-click's second click is not a second correction.
    if (event.detail > 1 || state.sending) return;
    if (action === "pick") pick(el.dataset.planMode);
    else if (action === "abandon" || action === "restore") correct(action);
    else if (action === "end-preview") {
      state.preview = null;
      onChange();
    } else if (action === "drill-on" || action === "drill-off") setDrill(action === "drill-on");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !state.open) return;
    state.open = false;
    onChange();
  });

  return {
    start: readMode,
    chip: () => chipHtml(state.view, state),
    banner: () => drillBannerHtml(state.view),
    holdingsNote: () => holdingsNoteHtml(state.view),
    render: () => modePageHtml(state.view, state),
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      if (active) {
        readSignals();
        readCycle();
        return;
      }
      timers.clearTimeout(signalsTimer);
      timers.clearTimeout(cycleTimer);
      state.preview = null;
    },
  };
}

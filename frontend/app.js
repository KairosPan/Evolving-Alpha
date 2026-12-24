// Startup code for the workbench. It builds each page once, shows the shell
// and the page the hash names, keeps the top bar's phase and clock current,
// and holds what the pages share: the dialog, the toast, and the session token
// that every write carries. The markup and its logic live in shell-ui.js. The
// mode module is on every tab: its chip in the top bar, its drill banner, and
// its line above the owner's own trades (#holdings/mine).
import { INDICES } from "./market-defaults.js";
import { createEvolutionPage } from "./evolution-page.js";
import { createHoldingsPage, holdingsTabs } from "./holdings-page.js";
import { createMarketPage } from "./market-page.js";
import { createMemoryPage } from "./memory-page.js";
import { createModeUI } from "./mode-page.js";
import { createNewsPage } from "./news-page.js";
import { createReviewPage } from "./review-page.js";
import { esc, readJson } from "./page-io.js";
import { createRedraw, placeholderPage, renderInto, renderShell, routeFromHash } from "./shell-ui.js";
import { createThemeEditor } from "./theme-editor.js";

const THEME_KEY = "lunhui.theme.v1";
const SESSION_MS = 30000;
const CLOCK_MS = 15000;
const TOAST_MS = 3400;
const NO_PHASE = "—";
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const CLOSE_ICON = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>';

const app = document.querySelector("#app");
const modal = document.querySelector("#modal");
const toastBox = document.querySelector("#toast");

function savedTheme() {
  try {
    return localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}
const state = { route: routeFromHash(location.hash), phase: NO_PHASE, token: "", theme: savedTheme(), started: false };

// ---- what the pages share ----

let toastTimer;
// Text only: industry names and the server's messages reach it.
function toast(text) {
  toastBox.textContent = String(text ?? "");
  toastBox.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastBox.classList.remove("show"), TOAST_MS);
}
// The title is text; the body and the footer are markup the caller built. The
// dialog opens with showModal(), so Escape closes it as well as close-modal.
function openModal(title, bodyHtml, footerHtml = "") {
  modal.innerHTML = `<div class="dialog-top"><h2 id="modal-title">${esc(title)}</h2>` +
    `<button type="button" class="icon-button" data-action="close-modal" aria-label="关闭">${CLOSE_ICON}</button></div>` +
    `<div class="dialog-body">${bodyHtml}</div>${footerHtml ? `<div class="dialog-actions">${footerHtml}</div>` : ""}`;
  if (!modal.open) modal.showModal();
}
function closeModal() {
  if (modal.open) modal.close();
}
// The token of the last session read that answered.
const getToken = () => state.token;

// ---- the pages, each made once: their document listeners are never removed ----

// What the pages draw through: it waits while an input method composes or the identity list is open.
const redraw = createRedraw({ draw: render });

const themeEditor = createThemeEditor({ openModal, closeModal, toast, getToken, onSaved: () => marketPage.refresh() });
// The news page reads on every tab (the number on its tab name), so its
// onChange draws the whole shell too; the market tab shows a theme's entries from it.
const newsPage = createNewsPage({ onChange: redraw.request, getToken });
const marketPage = createMarketPage({ onChange: redraw.request, toast, openModal, closeModal, getToken, editTheme: themeEditor.open, themeNews: (theme) => newsPage.themeNews(theme) });
const holdingsPage = createHoldingsPage({ onChange: redraw.request, toast, getToken });
// The analysis gets the indices and the first four watched codes, never the holdings.
const evolutionPage = createEvolutionPage({ onChange: redraw.request, toast, getSymbols: () => [...INDICES, ...marketPage.getWatch().slice(0, 4)] });
// A correction changes what the market board says of each signal: it is read again at once.
const modeUI = createModeUI({ onChange: redraw.request, toast, getToken, onCorrected: () => marketPage.refresh() });
// The 复盘 tab: what happened, day by day (the mode tab looks forward).
const reviewPage = createReviewPage({ onChange: redraw.request, getToken, toast, onThemesChanged: () => marketPage.refresh() });
// The 记忆 tab: the book, its cards, the owner's own rules; it follows today's stage from the mode module.
const memoryPage = createMemoryPage({ onChange: redraw.request, toast, getToken, todayStage: () => modeUI.stage() });
const pages = { market: marketPage, mode: modeUI, review: reviewPage, news: newsPage, holdings: holdingsPage, memory: memoryPage, evolution: evolutionPage };

function pageHtml({ tab, sub }) {
  if (tab === "evolution") return evolutionPage.render(sub);
  if (tab === "memory") return memoryPage.render(sub);
  // 持仓 opens on the paper account; the owner's own trades are one level down, under the mode's note.
  if (tab === "holdings") return sub === "mine" ? holdingsTabs(sub) + modeUI.holdingsNote() + holdingsPage.render(sub) : holdingsPage.render(sub);
  return pages[tab]?.render() ?? placeholderPage(tab);
}
// The whole of #app again, synchronously. The pages ask for it through `redraw`.
function render() {
  renderInto(app, renderShell({
    tab: state.route.tab, phaseLabel: state.phase, clock: CLOCK.format(new Date()), pageHtml: pageHtml(state.route), theme: state.theme,
    chipHtml: modeUI.chip(), noticeHtml: modeUI.banner(), badges: { news: newsPage.badge() },
  }));
}
function activate({ tab, sub }) {
  if (tab === "evolution") evolutionPage.setActive(true, sub);
  else if (tab === "memory") memoryPage.setActive(true, sub);
  else if (tab === "holdings") holdingsPage.setActive(true, sub);
  else pages[tab]?.setActive(true);
}
// The phase and the clock change in place, without re-rendering the page under them.
function showTopBar() {
  const phase = app.querySelector(".wb-phase"), clock = app.querySelector(".wb-clock");
  if (phase) {
    phase.textContent = state.phase;
    phase.dataset.phase = state.phase;
  }
  if (clock) clock.textContent = CLOCK.format(new Date());
}
// A failed read shows no phase and keeps the token from the last one that answered.
async function readSession() {
  try {
    const data = await readJson("/api/session");
    if (typeof data?.requestToken === "string" && data.requestToken) state.token = data.requestToken;
    state.phase = typeof data?.label === "string" && data.label.trim() ? data.label : NO_PHASE;
    if (data?.sessionLabel === "午间休市") state.phase = "午休";
  } catch {
    state.phase = NO_PHASE;
  }
  showTopBar();
}

// ---- events ----

document.addEventListener("click", (event) => {
  const action = event.target?.closest?.("[data-action]")?.dataset.action;
  if (action === "close-modal") closeModal();
  if (action === "theme") {
    state.theme = state.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(THEME_KEY, state.theme);
    } catch { /* kept for this visit only */ }
    document.body.dataset.theme = state.theme;
    redraw.now();
  }
});
// The page left is turned off before the page entered is turned on; a new
// sub-page of the same tab is handed to that tab's page.
window.addEventListener("hashchange", () => {
  const left = state.route.tab;
  state.route = routeFromHash(location.hash);
  closeModal();
  if (state.started) {
    if (left !== state.route.tab) pages[left]?.setActive(false);
    activate(state.route);
  }
  redraw.now();
  window.scrollTo(0, 0);
});

// ---- start ----

document.body.dataset.theme = state.theme;
render();
await readSession(); // the token is in hand before any page reads or writes
// The watchlist is known before an analysis can start, whichever tab opens first.
// It needs the token: moving an old browser list up is a write.
marketPage.loadWatch();
modeUI.start(); // the chip follows the mode on every tab
newsPage.start(); // the number on the news tab follows the 注意 entries on every tab
state.started = true;
activate(state.route);
redraw.request();
setInterval(readSession, SESSION_MS);
setInterval(showTopBar, CLOCK_MS);

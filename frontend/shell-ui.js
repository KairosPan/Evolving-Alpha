// The workbench shell: the seven tabs, the top bar (with the mode chip) and
// theme switch around the page on screen, the route a hash names, the note on the tab
// not built yet, and putting new markup on screen without disturbing what the
// owner is doing. app.js builds the pages and wires them to these.
import { esc } from "./page-io.js";

export const TABS = [["market", "行情"], ["review", "复盘"], ["mode", "模式"], ["news", "消息"], ["holdings", "持仓"], ["memory", "记忆"], ["evolution", "进化"]];

// Small line icons share a 24-unit grid and take the colour of their label.
const paths = {
  market: "M5 4v3m0 9v4M3 7h4v9H3zM12 2v4m0 6v4m-2-10h4v6h-4zM19 7v4m0 7v4m-2-11h4v7h-4z",
  review: "M3 5v5h5M3 10a9 9 0 1 1 1 6M12 7v5l3 2",
  mode: "M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5",
  news: "M5 11a7 7 0 0 1 14 0c0 3 1 4 2 6H3c1-2 2-3 2-6M10 20q2 2 4 0M12 3V2",
  holdings: "M3 7V6q0-2 2-2h12v4M3 6q0 2 2 2h14q2 0 2 2v8q0 2-2 2H5q-2 0-2-2V6m18 6h-4a2 2 0 0 0 0 4h4",
  memory: "M12 6C9 4 6 4 2 4v15q6-1 10 1 4-2 10-1V4q-6 0-10 2v14",
  evolution: "M3 18l7-7 4 4 7-9m-7 0h7v7",
  moon: "M20.8 14a9 9 0 0 1-10.9-11A9 9 0 1 0 20.8 14Z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5",
  pulse: "M2 12h5l3-8 4 16 3-8h5",
  add: "M5 12h14M12 5v14",
  refresh: "M20 4v6h-6M4 20v-6h6M4 9a8.5 8.5 0 0 1 16 1M20 15a8.5 8.5 0 0 1-16-1",
  pause: "M6 5h3v14H6zM15 5h3v14h-3z",
  play: "M6 4v16l13-8z",
  edit: "m4 16 12-12a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L8 20l-5 1zM14 6l4 4",
  grid: "M3 5h18v14H3zM3 10h18m-12 0v9m6-9v9",
};
export function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

// Every tab is built; a tab added later shows its note here until it is.
const PLACEHOLDERS = {};

// "#evolution/ai" is { tab: "evolution", sub: "ai" }. A hash that names no tab
// (empty, or the old shell's #overview and #watchlist) is the market tab.
export function routeFromHash(hash) {
  const [tab, ...rest] = String(hash ?? "").replace(/^#/, "").split("/");
  if (!TABS.some(([id]) => id === tab)) return { tab: "market", sub: null };
  return { tab, sub: rest.join("/") || null };
}

// The phase label and the clock are text. The rest is markup its owner built:
// chipHtml the mode chip (mode-page.js), noticeHtml a line across every tab
// (the drill's banner), pageHtml the page.
// `badges` puts a number after a tab's name (the news tab's new 注意 count); 0 shows none.
export function renderShell({ tab, phaseLabel, clock, pageHtml, theme, chipHtml = "", noticeHtml = "", badges = {} }) {
  const badge = (id) => (Number.isSafeInteger(badges[id]) && badges[id] > 0 ? `<span class="wb-badge" aria-label="${badges[id]} 条新的注意">${badges[id] > 99 ? "99+" : badges[id]}</span>` : "");
  const nav = TABS.map(([id, label]) => `<a href="#${id}"${id === tab ? ' aria-current="page"' : ""}>${icon(id)}${label}${badge(id)}</a>`).join("");
  const toggle = theme === "dark" ? "切换到浅色" : "切换到深色";
  return `<div class="wb-page"><header class="wb-top"><div class="wb-logo">轮回</div><nav class="wb-nav" aria-label="一级栏">${nav}</nav>` +
    `<span class="wb-phase" data-phase="${esc(phaseLabel)}">${esc(phaseLabel)}</span> <b class="wb-clock" title="北京时间">${esc(clock)}</b> ${chipHtml}` +
    `<button type="button" data-action="theme" aria-label="${toggle}" title="${toggle}">${icon(theme === "dark" ? "sun" : "moon")}</button></header>` +
    `${noticeHtml}<main>${pageHtml}</main></div>`;
}

// What a tab not built yet shows; nothing for the others.
export function placeholderPage(tab) {
  return Object.hasOwn(PLACEHOLDERS, tab) ? `<p class="wb-empty">${esc(PLACEHOLDERS[tab])}</p>` : "";
}

// The focused control's caret or selection, or null when it has none (a
// button, a date field).
function caretOf(el) {
  try {
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = el;
    return typeof start === "number" && typeof end === "number" ? { start, end, direction } : null;
  } catch {
    return null;
  }
}

// How an element without an id is known again in new markup: a link by its
// href, a button by its data-* attributes and their values. Null for any other
// element, and for a link or button with nothing to go by.
function keyOf(el) {
  const tag = String(el?.tagName ?? "").toLowerCase();
  if (tag === "a") {
    const href = el.getAttribute?.("href");
    return href ? `a ${href}` : null;
  }
  if (tag !== "button") return null;
  const data = Object.entries(el.dataset ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return data.length ? `button ${JSON.stringify(data)}` : null;
}
// The one element under `root` with this key; null when none or several match.
function onlyMatch(root, key) {
  const matches = [...root.querySelectorAll(key.slice(0, key.indexOf(" ")))].filter((el) => keyOf(el) === key);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Puts `html` into `root` now, before returning: a page that empties a form by
 * re-rendering relies on the old form being gone before the next click. Then
 * puts back what replacing the markup took away. When the focused element was
 * inside `root`: keyboard focus, on the element with the same id, or for a
 * link or button without one, on the single element with the same key (see
 * keyOf), and the caret or selection in a text field. Always: the window's
 * scroll position.
 */
export function renderInto(root, html, doc = globalThis.document) {
  const view = doc.defaultView;
  const x = view?.scrollX ?? 0, y = view?.scrollY ?? 0;
  const focused = doc.activeElement;
  const known = Boolean(focused) && focused !== doc.body;
  const id = known ? focused.id || "" : "";
  const key = known && !id ? keyOf(focused) : null;
  const caret = id ? caretOf(focused) : null;
  const offsets = new Map();
  for (const box of root.querySelectorAll("[data-scroll-key]")) {
    if (box.scrollLeft || box.scrollTop) offsets.set(box.dataset.scrollKey, [box.scrollLeft, box.scrollTop]);
  }
  root.innerHTML = html;
  if (offsets.size) {
    for (const box of root.querySelectorAll("[data-scroll-key]")) {
      const position = offsets.get(box.dataset.scrollKey);
      if (position) [box.scrollLeft, box.scrollTop] = position;
    }
  }
  // Focus still on the same element means it was outside `root` (in the dialog).
  const lost = (id || key) && doc.activeElement !== focused;
  const again = !lost ? null : id ? doc.getElementById(id) : onlyMatch(root, key);
  if (again) {
    again.focus({ preventScroll: true });
    if (caret) {
      try {
        again.setSelectionRange(caret.start, caret.end, caret.direction ?? undefined);
      } catch { /* the new element takes no caret */ }
    }
  }
  // Only when it moved: scrolling to where the window already is would cut short a smooth scroll.
  if (view && (view.scrollX !== x || view.scrollY !== y)) view.scrollTo(x, y);
}

// The 不对，我来定 form's identity list (market-page.js), and the keys that open a list.
const IDENTITY_SELECT = 'select[data-teach="identity"]';
const OPENING_KEYS = new Set([" ", "Enter", "ArrowDown", "ArrowUp", "F4"]);
const HOLD_CHECK_MS = 100;
// A press whose pointerup never comes (a native list took it, say) counts this long.
const PRESS_MS = 1000;
// How long a list not seen open is held after the press: in a browser that has
// said "open" of one this visit, and in one that has not (it may never say so).
const OPENS_WITHIN_MS = 1000;
const UNSEEN_LIST_MS = 30_000;
// Whether a list is open now, or null where the browser cannot say.
function isOpen(el) {
  try { return el.matches(":open"); } catch { return null; }
}

/**
 * The one gate in front of `draw`, which replaces the whole page: request()
 * draws at once, except while that would take something out of the person's
 * hands: an input method composing in a text box (its characters would be
 * lost), or the identity list open (it would shut before a pick). Then one
 * draw waits for the end: compositionend; for the list its change, Escape, a
 * click elsewhere, or closing without a pick where the browser tells; for both
 * the control losing focus or leaving the document. A press may open no list,
 * so one not seen open is let go after a time. now() draws whatever is held
 * and lets go of it, for what the person does. request({ own: true }), for
 * what their own write brings back, waits only for a list seen open or for
 * the input method, never for one of those times.
 *
 * Endings are heard on `view` (the window), after the pages' own listeners on
 * the document: a page keeps the text before the draw reads it.
 */
export function createRedraw({ draw, doc = globalThis.document, view = globalThis.window, timers = globalThis, now: time = Date.now }) {
  let hold = null; // { el, list, seenOpen, at }: the control that must not be replaced
  let pending = false, pressedAt = null, timer = null;
  let tellsOpen = false; // a list was seen open this visit

  function holding() {
    if (hold?.el.isConnected === false) hold = null;
    if (hold?.list) {
      const open = isOpen(hold.el);
      if (open) hold.seenOpen = tellsOpen = true;
      else if (hold.seenOpen || time() - hold.at >= (tellsOpen ? OPENS_WITHIN_MS : UNSEEN_LIST_MS)) hold = null;
    }
    return hold !== null;
  }
  // A button pressed as the hold ends stays until its click is through.
  const pressing = () => pressedAt !== null && time() - pressedAt < PRESS_MS;
  function settle() {
    timers.clearTimeout(timer);
    timer = null;
    if (holding() || (pending && pressing())) timer = timers.setTimeout(settle, HOLD_CHECK_MS);
    else if (pending) now();
  }
  function now() {
    hold = null;
    pending = false;
    timers.clearTimeout(timer);
    timer = null;
    draw();
  }
  function request({ own = false } = {}) {
    if (holding() && own && hold.list && !hold.seenOpen) hold = null;
    if (!holding() && !(pending && pressing())) return now();
    pending = true;
    settle();
  }
  function take(el, list) {
    hold = { el, list, seenOpen: false, at: time() };
    settle();
  }
  function release(event) {
    if (hold?.el === event.target) hold = null;
    settle();
  }

  doc.addEventListener("compositionstart", (event) => take(event.target, false), true);
  doc.addEventListener("pointerdown", (event) => {
    if (event.target?.matches?.(IDENTITY_SELECT)) {
      pressedAt = null;
      if (!event.button && !event.target.disabled) take(event.target, true);
    } else pressedAt = time();
  }, true);
  // A click elsewhere is the person's own doing: nothing it draws is held.
  doc.addEventListener("click", (event) => {
    pressedAt = null;
    if (hold?.el !== event.target) hold = null;
  }, true);
  doc.addEventListener("keydown", (event) => {
    // A key held down repeats: that is still the one press.
    if (!event.repeat && OPENING_KEYS.has(event.key) && event.target?.matches?.(IDENTITY_SELECT) && !event.target.disabled) take(event.target, true);
  }, true);
  view.addEventListener("click", settle);
  view.addEventListener("pointerup", () => {
    pressedAt = null;
    // The click comes right after; without one, the check draws.
    if (pending && timer === null) settle();
  });
  view.addEventListener("compositionend", release);
  view.addEventListener("focusout", release);
  view.addEventListener("change", release);
  view.addEventListener("keydown", (event) => { if (event.key === "Escape" && hold?.list) release(event); });
  return { request, now };
}

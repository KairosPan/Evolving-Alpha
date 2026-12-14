// The workbench shell: the seven tabs, the top bar (with the mode chip) and
// footer around the page on screen, the route a hash names, the note on the tab
// not built yet, and putting new markup on screen without disturbing what the
// owner is doing. app.js builds the pages and wires them to these.
import { esc } from "./page-io.js";

export const TABS = [["market", "行情"], ["review", "复盘"], ["mode", "模式"], ["news", "消息"], ["holdings", "持仓"], ["memory", "记忆"], ["evolution", "进化"]];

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
  const nav = TABS.map(([id, label]) => `<a href="#${id}"${id === tab ? ' aria-current="page"' : ""}>${label}${badge(id)}</a>`).join("");
  return `<div class="wb-page"><header class="wb-top"><div class="wb-logo">轮回</div><nav class="wb-nav" aria-label="一级栏">${nav}</nav>` +
    `<span class="wb-phase">${esc(phaseLabel)}</span> <b class="wb-clock">${esc(clock)}</b> ${chipHtml}</header>` +
    `${noticeHtml}<main>${pageHtml}</main>` +
    `<footer class="wb-foot"><button type="button" data-action="theme">${theme === "dark" ? "浅色" : "深色"}</button></footer></div>`;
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
  root.innerHTML = html;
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

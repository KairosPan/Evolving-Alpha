import test from "node:test";
import assert from "node:assert/strict";
import { TABS, placeholderPage, renderInto, renderShell, routeFromHash } from "../shell-ui.js";

const shell = (options = {}) => renderShell({ tab: "holdings", phaseLabel: "盘中", clock: "10:42", pageHtml: "<p>页</p>", theme: "light", ...options });

test("seven tabs in the agreed order (复盘 before 模式, 2026-12-09), the current one marked", () => {
  const html = shell();
  const links = [...html.matchAll(/<a href="#(\w+)"[^>]*><svg class="icon"[^>]*aria-hidden="true"><path d="[Mm][^"]+"\/><\/svg>([^<]+)<\/a>/g)];
  assert.deepEqual(links.map(([, id, label]) => [id, label]), TABS);
  assert.match(html, /href="#holdings" aria-current="page"/);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  assert.match(html, /class="wb-phase" data-phase="盘中">盘中<\/span> <b class="wb-clock" title="北京时间">10:42<\/b>/);
  assert.doesNotMatch(html, /模拟研究|sidebar|data-mode|模式未接入/);
  assert.deepEqual(TABS, [["market", "行情"], ["review", "复盘"], ["mode", "模式"], ["news", "消息"], ["holdings", "持仓"], ["memory", "记忆"], ["evolution", "进化"]]);
});

test("the shell has a logo, labelled nav and accessible theme switch in its header, then the page in <main>", () => {
  const html = shell();
  assert.match(html, /^<div class="wb-page"><header class="wb-top"><div class="wb-logo">轮回<\/div><nav class="wb-nav" aria-label="一级栏">/);
  assert.match(html, /10:42<\/b> <button type="button" data-action="theme" aria-label="切换到深色" title="切换到深色"><svg class="icon"[^>]*aria-hidden="true">.*?<\/svg><\/button><\/header><main><p>页<\/p><\/main><\/div>$/);
});

test("the mode chip goes before the theme switch and a notice between the bar and the page, both as given", () => {
  const html = shell({ chipHtml: '<button type="button" class="wb-chip"><b>修复</b></button>', noticeHtml: '<p class="wb-drill">合成演练</p>' });
  assert.match(html, /10:42<\/b> <button type="button" class="wb-chip"><b>修复<\/b><\/button><button type="button" data-action="theme".*?<\/button><\/header><p class="wb-drill">合成演练<\/p><main><p>页<\/p><\/main>/);
});

test("in dark the theme switch offers light", () => {
  assert.match(shell({ theme: "dark" }), /data-action="theme" aria-label="切换到浅色" title="切换到浅色"><svg class="icon"[^>]*aria-hidden="true">.*?<\/svg><\/button>/);
});

test("the phase and clock are text; the page markup goes in as given", () => {
  const html = shell({ phaseLabel: '<img src=x onerror="1">', clock: "<b>", pageHtml: '<section id="p">页</section>' });
  assert.ok(!html.includes("<img"), "the phase label is escaped");
  assert.ok(html.includes("&lt;img src=x onerror=&quot;1&quot;&gt;"));
  assert.ok(html.includes("&lt;b&gt;"));
  assert.ok(html.includes('<main><section id="p">页</section></main>'));
});

test("routes", () => {
  assert.deepEqual(routeFromHash("#evolution/ai"), { tab: "evolution", sub: "ai" });
  assert.deepEqual(routeFromHash("#holdings"), { tab: "holdings", sub: null });
  for (const h of ["", "#", "#overview", "#watchlist", "#plans", "#nope/x"]) assert.deepEqual(routeFromHash(h), { tab: "market", sub: null });
  assert.deepEqual(routeFromHash("#evolution"), { tab: "evolution", sub: null });
  assert.deepEqual(routeFromHash("#evolution/"), { tab: "evolution", sub: null });
  assert.deepEqual(routeFromHash("#mode"), { tab: "mode", sub: null });
  assert.deepEqual(routeFromHash("#memory/stage/x"), { tab: "memory", sub: "stage/x" });
  assert.deepEqual(routeFromHash(undefined), { tab: "market", sub: null });
});

test("every tab is built: no placeholder is left", () => {
  for (const tab of ["market", "mode", "review", "news", "holdings", "memory", "evolution", "constructor"]) assert.equal(placeholderPage(tab), "");
});

test("a badge after a tab name, only for a positive count", () => {
  const html = (badges) => renderShell({ tab: "market", phaseLabel: "盘中", clock: "10:00", pageHtml: "", theme: "light", badges });
  assert.match(html({ news: 3 }), /<a href="#news"><svg[^>]*aria-hidden="true">.*?<\/svg>消息<span class="wb-badge" aria-label="3 条新的注意">3<\/span><\/a>/);
  assert.match(html({ news: 120 }), />99\+<\/span>/);
  assert.doesNotMatch(html({ news: 0 }), /wb-badge/);
  assert.doesNotMatch(html({}), /wb-badge/);
});

// ---- renderInto ----

// A document just big enough for renderInto. The root's markup makes its
// controls (input, textarea, select, button, a), found by id or by tag as in a
// browser, with their attributes and data-* set; new markup drops the old ones,
// and focus on a dropped control falls back to <body>. `jump` models a page
// that is short for a moment and pulls the window up.
function fakeDocument({ scrollX = 0, scrollY = 0, jump = true } = {}) {
  const body = { id: "" };
  const scrolls = [];
  let controls = [];
  const doc = {
    body,
    activeElement: body,
    getElementById: (id) => controls.find((el) => el.id === id) ?? null,
    defaultView: {
      scrollX, scrollY,
      scrollTo(x, y) {
        scrolls.push([x, y]);
        this.scrollX = x;
        this.scrollY = y;
      },
    },
  };
  function control(tag, markup) {
    const attributes = new Map([...markup.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]));
    const dataset = Object.fromEntries([...attributes].filter(([name]) => name.startsWith("data-"))
      .map(([name, value]) => [name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), value]));
    const type = attributes.get("type") ?? "text";
    const text = tag === "textarea" || (tag === "input" && ["text", "search"].includes(type));
    return {
      tagName: tag.toUpperCase(), id: attributes.get("id") ?? "", dataset, focusCalls: [], selections: [],
      getAttribute: (name) => attributes.get(name) ?? null,
      selectionStart: text ? 0 : null, selectionEnd: text ? 0 : null, selectionDirection: text ? "none" : null,
      focus(options) {
        this.focusCalls.push(options);
        doc.activeElement = this;
      },
      setSelectionRange(start, end, direction) {
        if (!text) throw Object.assign(new Error("not a text field"), { name: "InvalidStateError" });
        this.selections.push([start, end, direction]);
        Object.assign(this, { selectionStart: start, selectionEnd: end, selectionDirection: direction });
      },
    };
  }
  const root = {
    html: "",
    querySelectorAll: (tag) => controls.filter((el) => el.tagName === tag.toUpperCase()),
    get innerHTML() { return this.html; },
    set innerHTML(html) {
      this.html = html;
      const dropped = controls;
      controls = [...html.matchAll(/<(input|textarea|select|button|a)\b([^>]*)>/g)].map(([, tag, attributes]) => control(tag, attributes));
      if (dropped.includes(doc.activeElement)) doc.activeElement = body;
      if (jump) doc.defaultView.scrollY = 0;
    },
  };
  // Focuses the control with this id (or the n-th control) the way a click would, with a selection.
  const focus = (find, selection) => {
    const el = typeof find === "number" ? controls[find] : doc.getElementById(find);
    doc.activeElement = el;
    if (selection) [el.selectionStart, el.selectionEnd, el.selectionDirection] = selection;
    return el;
  };
  return { doc, root, scrolls, focus };
}

const FORM = '<div><input id="trade-symbol" class="wb-in" value=""><input id="trade-date" type="date"><button type="button">记下</button></div>';

test("renderInto puts the markup in before it returns", () => {
  const { doc, root } = fakeDocument();
  const result = renderInto(root, "<p>新的</p>", doc);
  assert.equal(root.innerHTML, "<p>新的</p>");
  assert.equal(result, undefined, "nothing to wait for");
});

test("focus and the caret come back to the field with the same id", () => {
  const { doc, root, focus } = fakeDocument();
  renderInto(root, FORM, doc);
  const before = focus("trade-symbol", [2, 5, "backward"]);
  renderInto(root, FORM.replace('value=""', 'value="002242"'), doc);
  const after = doc.getElementById("trade-symbol");
  assert.notEqual(after, before, "the field is a new element");
  assert.equal(doc.activeElement, after);
  assert.deepEqual(after.focusCalls, [{ preventScroll: true }]);
  assert.deepEqual(after.selections, [[2, 5, "backward"]]);
});

test("a field without a caret (a date) gets focus back and no selection", () => {
  const { doc, root, focus } = fakeDocument();
  renderInto(root, FORM, doc);
  focus("trade-date");
  assert.doesNotThrow(() => renderInto(root, FORM, doc));
  const after = doc.getElementById("trade-date");
  assert.equal(doc.activeElement, after);
  assert.deepEqual(after.selections, []);
});

test("a focused element with nothing to know it by, or one the new markup lacks, is left alone without throwing", () => {
  const { doc, root, focus } = fakeDocument();
  renderInto(root, FORM, doc);
  focus(2); // this 记下 has no id, no href and no data-*
  assert.doesNotThrow(() => renderInto(root, FORM, doc));
  assert.equal(doc.activeElement, doc.body);
  focus("trade-symbol", [1, 1, "none"]);
  assert.doesNotThrow(() => renderInto(root, "<p>别的页</p>", doc));
  assert.equal(doc.activeElement, doc.body);
  doc.activeElement = null; // nothing focused at all
  assert.doesNotThrow(() => renderInto(root, FORM, doc));
});

test("a nav link without an id keeps focus across a re-render, found by its href", () => {
  const { doc, root, focus } = fakeDocument();
  const page = (tab) => renderShell({ tab, phaseLabel: "盘中", clock: "10:42", pageHtml: "<p>页</p>", theme: "light" });
  renderInto(root, page("market"), doc);
  focus(4); // the fifth link: 持仓
  assert.equal(doc.activeElement.getAttribute("href"), "#holdings");
  renderInto(root, page("holdings"), doc);
  const after = doc.activeElement;
  assert.notEqual(after, doc.body);
  assert.equal(after.getAttribute("href"), "#holdings");
  assert.equal(after.getAttribute("aria-current"), "page", "the link in the new markup");
  assert.deepEqual(after.focusCalls, [{ preventScroll: true }]);
});

test("a button without an id keeps focus, found by its data-* attributes and their values", () => {
  const { doc, root, focus } = fakeDocument();
  const line = (paused) => `<p class="freshness">行情 10:42:05<button type="button" data-market-page="refresh">刷新</button>` +
    `<button type="button" data-market-page="pause">${paused ? "继续" : "暂停"}</button></p>`;
  renderInto(root, line(false), doc);
  focus(0);
  renderInto(root, line(true), doc);
  assert.equal(doc.activeElement.dataset.marketPage, "refresh");
  assert.deepEqual(doc.activeElement.focusCalls, [{ preventScroll: true }]);

  // Every data-* value counts, whatever order the attributes come in.
  const heads = (order) => ['data-theme-id="a"', 'data-theme-id="b"'].map((id) =>
    `<button type="button" ${order ? `${id} data-market-page="select"` : `data-market-page="select" ${id}`}>题材</button>`).join("");
  renderInto(root, heads(false), doc);
  focus(1);
  renderInto(root, heads(true), doc);
  assert.deepEqual(doc.activeElement.dataset, { themeId: "b", marketPage: "select" });
});

test("two buttons alike: focus is not moved, and nothing throws; a link that is gone leaves focus alone", () => {
  const { doc, root, focus } = fakeDocument();
  const twice = '<button type="button" data-holdings="void" data-id="r1">撤销</button><button type="button" data-holdings="void" data-id="r1">撤销</button>';
  renderInto(root, '<button type="button" data-holdings="void" data-id="r1">撤销</button>', doc);
  focus(0);
  assert.doesNotThrow(() => renderInto(root, twice, doc));
  assert.equal(doc.activeElement, doc.body);
  assert.deepEqual(root.querySelectorAll("button").map((el) => el.focusCalls), [[], []]);

  renderInto(root, '<a href="#news">消息</a>', doc);
  focus(0);
  assert.doesNotThrow(() => renderInto(root, '<a href="#market">行情</a>', doc));
  assert.equal(doc.activeElement, doc.body);
});

test("focus outside the root (a field in the open dialog) is not touched", () => {
  const { doc, root } = fakeDocument();
  renderInto(root, FORM, doc);
  const dialogField = { id: "trade-symbol", focus() { throw new Error("must not be refocused"); }, selectionStart: 3, selectionEnd: 3 };
  doc.activeElement = dialogField;
  renderInto(root, FORM, doc);
  assert.equal(doc.activeElement, dialogField);
  assert.deepEqual(doc.getElementById("trade-symbol").focusCalls, []);
});

test("a redraw keeps the matching table offset but starts a different stock's detail at the top", () => {
  const { doc } = fakeDocument();
  const box = (scrollKey, scrollLeft = 0, scrollTop = 0) => ({ dataset: { scrollKey }, scrollLeft, scrollTop });
  let boxes = [box("history-robotics", 60), box("detail-robotics-sh603278", 0, 120)];
  const root = {
    querySelectorAll: (selector) => selector === "[data-scroll-key]" ? boxes : [],
    set innerHTML(html) { boxes = html.split(" ").map((key) => box(key)); },
  };
  renderInto(root, "detail-robotics-sh603278 history-robotics", doc);
  assert.deepEqual(boxes, [box("detail-robotics-sh603278", 0, 120), box("history-robotics", 60)]);
  renderInto(root, "detail-robotics-sz002050 history-robotics", doc);
  assert.deepEqual(boxes, [box("detail-robotics-sz002050"), box("history-robotics", 60)]);
});

test("the window scroll comes back after the markup is replaced, and is left alone when it did not move", () => {
  const moved = fakeDocument({ scrollX: 0, scrollY: 640 });
  renderInto(moved.root, FORM, moved.doc);
  assert.deepEqual(moved.scrolls, [[0, 640]]);
  assert.equal(moved.doc.defaultView.scrollY, 640);

  // A smooth scroll a module started is not cut short by a re-render that changed nothing.
  const still = fakeDocument({ scrollY: 300, jump: false });
  renderInto(still.root, FORM, still.doc);
  assert.deepEqual(still.scrolls, []);
});

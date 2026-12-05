import test from "node:test";
import assert from "node:assert/strict";
import { TABS, placeholderPage, renderInto, renderShell, routeFromHash } from "../shell-ui.js";

const shell = (options = {}) => renderShell({ tab: "holdings", phaseLabel: "盘中", clock: "10:42", pageHtml: "<p>页</p>", theme: "light", ...options });

test("five tabs in the agreed order, the current one marked", () => {
  const html = shell();
  assert.match(html, /href="#market"[^>]*>行情[\s\S]*href="#mode"[^>]*>模式[\s\S]*href="#news"[^>]*>消息[\s\S]*href="#holdings"[^>]*aria-current="page"[^>]*>持仓[\s\S]*href="#evolution"[^>]*>进化/);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  assert.match(html, /wb-phase[^>]*>盘中[\s\S]*wb-clock[^>]*>10:42[\s\S]*模式未接入[\s\S]*<p>页<\/p>[\s\S]*data-action="theme"[^>]*>深色/);
  assert.doesNotMatch(html, /模拟研究|sidebar|data-mode/);
  assert.deepEqual(TABS, [["market", "行情"], ["mode", "模式"], ["news", "消息"], ["holdings", "持仓"], ["evolution", "进化"]]);
});

test("the shell has the markup the stylesheet expects: logo, labelled nav, page in <main>, footer", () => {
  const html = shell();
  assert.match(html, /^<div class="wb-page"><header class="wb-top"><div class="wb-logo">轮回<\/div><nav class="wb-nav" aria-label="一级栏">/);
  assert.match(html, /<span class="wb-chip is-off">模式未接入<\/span><\/header><main><p>页<\/p><\/main><footer class="wb-foot"><button type="button" data-action="theme">深色<\/button><\/footer><\/div>$/);
});

test("in dark the footer button offers light", () => {
  assert.match(shell({ theme: "dark" }), /data-action="theme"[^>]*>浅色</);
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
  assert.deepEqual(routeFromHash(undefined), { tab: "market", sub: null });
});

test("unbuilt tabs say when they arrive", () => {
  assert.match(placeholderPage("mode"), /模式和纠错还没接上。它们要读进化账本，在第二段接入。/);
  assert.match(placeholderPage("news"), /消息栏还没接上，在第三段接入。/);
  assert.match(placeholderPage("mode"), /^<p class="wb-empty">/);
  for (const tab of ["market", "holdings", "evolution", "constructor"]) assert.equal(placeholderPage(tab), "");
});

// ---- renderInto ----

// A document just big enough for renderInto. The root's markup makes its
// controls (input, textarea, select, button, a), found by id as in a browser;
// new markup drops the old ones, and focus on a dropped control falls back to
// <body>. `jump` models a page that is short for a moment and pulls the window up.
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
  function control(tag, attributes) {
    const id = /\bid="([^"]*)"/.exec(attributes)?.[1] ?? "";
    const type = /\btype="([^"]*)"/.exec(attributes)?.[1] ?? "text";
    const text = tag === "textarea" || (tag === "input" && ["text", "search"].includes(type));
    return {
      tag, id, focusCalls: [], selections: [],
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

test("a focused element with no id, or one the new markup lacks, is left alone without throwing", () => {
  const { doc, root, focus } = fakeDocument();
  renderInto(root, FORM, doc);
  focus(2); // 记下 has no id
  assert.doesNotThrow(() => renderInto(root, FORM, doc));
  assert.equal(doc.activeElement, doc.body);
  focus("trade-symbol", [1, 1, "none"]);
  assert.doesNotThrow(() => renderInto(root, "<p>别的页</p>", doc));
  assert.equal(doc.activeElement, doc.body);
  doc.activeElement = null; // nothing focused at all
  assert.doesNotThrow(() => renderInto(root, FORM, doc));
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

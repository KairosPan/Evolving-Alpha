import assert from "node:assert/strict";
import test from "node:test";
import { createCycleReviewUI } from "../cycle-review-ui.js";

test("opens the current close and switches all archived views and citations by review date", (t) => {
  const listeners = new Map();
  t.mock.method(globalThis, "fetch", () => assert.fail("dated reviews must render locally"));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    addEventListener: (type, handler) => listeners.set(type, handler),
    querySelector: () => null,
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, "document", previous) : delete globalThis.document);
  const ui = createCycleReviewUI({ onChange() {} });
  ui.setActive(true);
  const date = (value, selector = "[data-cycle-review-date]") => listeners.get("change")({
    target: { value, matches: (candidate) => candidate === selector },
  });
  const click = (view) => listeners.get("click")({
    target: { closest: () => ({ dataset: { cycleReviewView: view } }) },
  });

  let html = ui.render();
  assert.match(html, /value="2026-11-18" selected/);
  assert.match(html, /九阳股份/);
  assert.match(html, /华东重机/);
  assert.match(html, /百洋股份/);
  assert.match(html, /阳光照明/);
  assert.match(html, /1225675386.PDF/);
  assert.doesNotMatch(html, /东方海洋晋级/);
  date("2026-11-06", "[data-sector-date]");
  assert.equal(ui.render(), html);
  click("cycle");
  assert.match(ui.render(), /1,318 \/ 4,133/);

  date("2026-11-06");
  html = ui.render();
  assert.match(html, /value="2026-11-06" selected/);
  assert.match(html, /五个交易日，观察独立性/);
  assert.doesNotMatch(html, /1225675386.PDF/);
  click("cycle");
  assert.match(ui.render(), /758 \/ 4,741/);
  click("leaders");
  assert.match(ui.render(), /新华传媒/);
  date("2026-11-18");
  assert.match(ui.render(), /34.67 元/);

  // Every view of every date, source list included, without the old shell's glyphs.
  const shown = [];
  for (const day of ["2026-11-18", "2026-11-06"]) {
    date(day);
    for (const view of ["relationship", "cycle", "leaders"]) { click(view); shown.push(ui.render()); }
  }
  assert.doesNotMatch(shown.join(""), /↗|✧|真实模式|→\s*<\/(a|button)>/);
});

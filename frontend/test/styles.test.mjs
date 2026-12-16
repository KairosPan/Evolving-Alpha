import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), "utf8");

test("tokens carry the approved values for light and dark", async () => {
  const css = await read("workbench.css");
  for (const pair of ["--bg:#ffffff", "--band:#f1f3f8", "--ink:#12151a", "--ink2:#5b6472", "--ink3:#677080", "--line:#e6e9ef", "--accent:#2748e0", "--up:#d43c3c", "--down:#12804c", "--warn:#8a5600", "--warn-bg:#fdf3dc"])
    assert.ok(css.replace(/\s/g, "").includes(pair), pair);
  const dark = css.slice(css.indexOf('[data-theme="dark"]')).replace(/\s/g, "");
  for (const pair of ["--bg:#0f1216", "--ink:#eef1f5", "--accent:#7d97ff", "--up:#ff6b6b", "--down:#3ecf8e"]) assert.ok(dark.includes(pair), pair);
});

test("hidden means hidden, whatever display a class gives the element", async () => {
  const css = (await read("workbench.css")).replace(/\s/g, "");
  assert.ok(css.includes("[hidden]{display:none!important;}"));
  // It sits in the base section, before any component rule.
  assert.ok(css.indexOf("[hidden]{") < css.indexOf(".wb-page{"));
});

// The declarations of the first rule whose selector list is exactly `selector`, comments aside.
const rule = (css, selector) => {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found = new RegExp(`(?:^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\>]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(plain);
  return found ? found[1].replace(/\s/g, "") : null;
};

test("final fix S5: the holdings head and rows size their columns from the same font size", async () => {
  const css = await read("workbench.css");
  // The column widths are in em: the 13px goes on the head's cells, not on the grid itself.
  assert.ok(!rule(css, ".hd-head").includes("font-size"), rule(css, ".hd-head"));
  assert.ok(rule(css, ".hd-head > *")?.includes("font-size:13px"));
});

test("final fix S6: the page keeps room for the scrollbar, so the header does not shift between short and long tabs", async () => {
  const css = await read("workbench.css");
  assert.equal(rule(css, "html"), "scrollbar-gutter:stable;");
});

test("nothing from the old shell or the synthetic pages survives", async () => {
  for (const name of ["workbench.css", "legacy-modules.css"]) {
    const css = await read(name);
    for (const gone of [".sidebar", "--sidebar", ".demo-mode-note", ".theme-list", ".plan-", ".risk-line", ".candidate-", ".main-chart", ".cycle-step"])
      assert.ok(!css.includes(gone), `${name} still has ${gone}`);
  }
});

test("the kept modules still have their rules", async () => {
  const css = await read("legacy-modules.css");
  for (const kept of [".analysis-panel", ".cycle-review-panel", ".core-sector-panel", ".panel", ".data-table", "--green:var(--accent)"])
    assert.ok(css.replace(/\s/g, "").includes(kept.replace(/\s/g, "")), kept);
});

test("the review's figures share one row whatever their number; two by two only on a narrow card", async () => {
  const css = await read("workbench.css");
  const tiles = rule(css, ".rv-tiles");
  assert.ok(tiles?.includes("grid-auto-flow:column") && tiles.includes("grid-auto-columns:minmax(0,1fr)"), tiles);
  assert.ok(!tiles.includes("grid-template-columns"), "no fixed four columns, which leave a row half empty with two figures");
  assert.match(css.replace(/\s/g, ""), /@container\(max-width:480px\)\{\.rv-tiles\{grid-auto-flow:row;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);\}\}/);
});

test("a wrapped line of key times never starts with a dash: the dash trails each step but the last", async () => {
  const css = (await read("workbench.css")).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!css.includes(".mode-steps li + li::before"), "a leading dash starts the next line when the steps wrap");
  assert.match(rule(css, ".mode-steps li:not(:last-child)::after") ?? "", /content:"—"/);
});

test("the model's answer box and its dashed chip have their own light and dark values", async () => {
  const css = await read("workbench.css");
  const flat = css.replace(/\s/g, "");
  for (const pair of ["--panel:#f6f7fb", "--prop:#3b4a8f", "--prop-line:#8a97c9"]) assert.ok(flat.includes(pair), pair);
  const dark = css.slice(css.indexOf('[data-theme="dark"]'), css.indexOf("color-scheme: dark")).replace(/\s/g, "");
  for (const name of ["--panel:", "--prop:", "--prop-line:"]) assert.ok(dark.includes(name), name);
  assert.ok(rule(css, ".ans-box")?.includes("background:var(--panel)"));
  assert.ok(rule(css, ".ans-prop")?.includes("dashedvar(--prop-line)"));
});

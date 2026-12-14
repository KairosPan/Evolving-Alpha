import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createWorkbenchServer } from "../server.mjs";

const frontend = new URL("../", import.meta.url);
// The static whitelist: the page, its modules and stylesheets, the icon.
const SERVED = [
  "index.html", "app.js", "shell-ui.js", "page-io.js", "market-page.js", "watch-editor.js", "theme-editor.js",
  "holdings-page.js", "evolution-page.js", "mode-page.js", "mode-words.js", "review-page.js", "news-page.js", "memory-page.js", "cycle-view.js", "evolution-views.js", "market-defaults.js", "core-sector-ui.js", "cycle-review-ui.js",
  "cycle-review-data.js", "analysis-ui.js", "workbench.css", "legacy-modules.css", "favicon.svg",
];
const GONE = ["data.js", "market-ui.js", "styles.css"];

// The server with empty fake services: nothing here reaches an API.
async function start(t) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {} });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}` };
}
const status = async (url) => {
  const response = await fetch(url);
  await response.arrayBuffer();
  return response.status;
};

test("the new browser files are served; server modules and deleted files are not", async (t) => {
  const { base } = await start(t);
  for (const name of ["", "app.js", "shell-ui.js", "market-page.js", "theme-editor.js", "holdings-page.js", "evolution-page.js", "workbench.css", "legacy-modules.css", "analysis-ui.js"])
    assert.equal(await status(`${base}/${name}`), 200, name);
  for (const name of ["data.js", "market-ui.js", "styles.css", "workbench-store.mjs", "trades-ledger.mjs", "holdings-service.mjs", "themes-service.mjs", "server.mjs", "core-sector-config.mjs"])
    assert.equal(await status(`${base}/${name}`), 404, name);
  const html = await (await fetch(base)).text();
  assert.match(html, /workbench\.css[\s\S]*legacy-modules\.css[\s\S]*app\.js/);
});

test("exactly the whitelist is served: every other file in the folder, server modules and harness included, is 404", async (t) => {
  const { base } = await start(t);
  for (const name of SERVED) assert.equal(await status(`${base}/${name}`), 200, name);
  const files = [
    ...(await readdir(frontend, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name),
    ...(await readdir(new URL("harness/", frontend))).map((name) => `harness/${name}`),
  ];
  for (const name of GONE) assert.ok(!files.includes(name), `${name} is deleted`);
  const others = files.filter((name) => !SERVED.includes(name));
  assert.ok(others.includes("server.mjs") && others.includes("core-sector-config.mjs") && others.includes("package.json"));
  for (const name of [...others, ...GONE]) assert.equal(await status(`${base}/${name}`), 404, name);
});

test("every file the page loads, and every module those import, is on the whitelist", async () => {
  const html = await readFile(new URL("index.html", frontend), "utf8");
  const loaded = [...html.matchAll(/\b(?:href|src)="\/?([\w.-]+)"/g)].map(([, name]) => name);
  assert.deepEqual(loaded.filter((name) => name.endsWith(".css") || name.endsWith(".js")), ["workbench.css", "legacy-modules.css", "app.js"]);
  assert.match(html, /<title>轮回<\/title>/);
  assert.match(html, /<dialog id="modal" class="modal"/);
  assert.match(html, /<div id="toast" class="toast"/);
  const queue = loaded.filter((name) => name.endsWith(".js"));
  const seen = new Set(loaded);
  while (queue.length) {
    const source = await readFile(new URL(queue.shift(), frontend), "utf8");
    for (const [, name] of source.matchAll(/\bfrom\s+"\.\/([\w.-]+)"/g))
      if (!seen.has(name)) {
        seen.add(name);
        queue.push(name);
      }
  }
  for (const name of seen) assert.ok(SERVED.includes(name), `${name} is loaded but not served`);
  for (const name of ["shell-ui.js", "page-io.js", "watch-editor.js", "cycle-review-data.js", "market-defaults.js"]) assert.ok(seen.has(name), name);
});

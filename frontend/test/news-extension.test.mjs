import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

// The extension's feed.js is a classic script; it is loaded the way Chrome loads it.
async function feed() {
  const source = await readFile(new URL("../extension/tgb-follow/feed.js", import.meta.url), "utf8");
  const context = {};
  context.globalThis = context;
  runInNewContext(source, context);
  return context.lunhuiFeed;
}
const at = (beijing) => new Date(`${beijing}+08:00`);

test("the page is reloaded every five minutes in trading hours, Beijing time, and left alone otherwise", async () => {
  const { nextLook } = await feed();
  assert.equal(nextLook(at("2026-12-09T09:10:00")), 300000);
  assert.equal(nextLook(at("2026-12-09T11:35:00")), 300000);
  assert.equal(nextLook(at("2026-12-09T12:00:00")), null, "lunch");
  assert.equal(nextLook(at("2026-12-09T14:59:00")), 300000);
  assert.equal(nextLook(at("2026-12-09T15:06:00")), null);
  assert.equal(nextLook(at("2026-12-09T08:40:00")), null);
  assert.equal(nextLook(at("2026-12-12T10:00:00")), null, "Saturday");
});

test("the manifest reads one Taoguba page and talks only to this machine", async () => {
  const manifest = JSON.parse(await readFile(new URL("../extension/tgb-follow/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.deepEqual(manifest.content_scripts.map((script) => script.matches), [["https://www.tgb.cn/user/getMoreListAction*"]]);
});

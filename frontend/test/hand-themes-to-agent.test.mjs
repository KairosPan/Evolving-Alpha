import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLineService } from "../line-service.mjs";
import { createWorkbenchServer } from "../server.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";
import { HANDOVER, handOver } from "../scripts/hand-themes-to-agent.mjs";

const NO_POOLS = { up: async () => { throw new Error("no pool in tests"); }, market: async () => { throw new Error("no pool in tests"); } };
const NOW = () => new Date("2026-12-17T12:00:00Z");
const theme = (id, name, symbol) => ({
  id, name, description: `2026-12-17 Claude 补的：${name}`, index: null,
  cores: [{ symbol, name: `股${symbol}`, role: "12-17 会话写的说明" }], followers: [], universeNote: "",
});
const SEED = [
  theme("robotics", "物理AI·机器人", "sz000001"),
  theme("auto-20261217-01", "JEPA", "sh601777"),
  theme("auto-20261217-02", "网络安全·AI安全", "sz002467"),
  theme("auto-20261217-03", "端侧AI·消费电子", "sz002045"),
];

async function workbench(t, seed = SEED) {
  const dir = await mkdtemp(join(tmpdir(), "hand-over-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ dir });
  const themes = createThemesService({ store, seed, resolveNames: async () => new Map() });
  let n = 0;
  const lines = createLineService({ store, themes, reasons: null, now: NOW, newId: () => `rec${++n}` });
  await lines.bootstrap();
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, store, themes, lines, now: NOW });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  return { base: `http://127.0.0.1:${server.address().port}`, lines, store };
}

test("the three themes of 12-17 go to the agent, by the owner, each with its reason; run again it changes nothing", async (t) => {
  const { base, lines, store } = await workbench(t);
  const said = [];
  const first = await handOver({ base, log: (line) => said.push(line) });
  assert.deepEqual([first.applied, first.refused], [3, []]);
  for (const { themeId } of HANDOVER) assert.equal(lines.state().themes.get(themeId).owner, "agent", themeId);
  assert.equal(lines.state().themes.get("robotics").owner, "owner", "the owner's robot theme stays his");
  const written = store.readLines("lines.jsonl").records.filter((r) => r.kind === "theme.link" && r.by === "owner");
  assert.deepEqual(written.map((r) => [r.themeId, r.owner]), HANDOVER.map(({ themeId }) => [themeId, "agent"]));
  assert.ok(written.every((r) => r.why.includes("12-17") && r.why.includes("交给 agent")));
  assert.ok(said.some((line) => line.includes("题材“JEPA”交给 agent 管")));

  const again = await handOver({ base, log: () => {} });
  assert.deepEqual([again.applied, again.refused, again.records], [0, [], []]);
  assert.equal(store.readLines("lines.jsonl").records.filter((r) => r.kind === "theme.link" && r.by === "owner").length, 3);
});

test("a theme not on the list is said plainly; the others still go", async (t) => {
  const { base, lines } = await workbench(t, SEED.filter((x) => x.id !== "auto-20261217-03"));
  const said = [];
  const result = await handOver({ base, log: (line) => said.push(line) });
  assert.equal(result.applied, 2);
  assert.deepEqual(result.refused.map((r) => [r.themeId, r.reason]), [["auto-20261217-03", "名单里没有这个题材，刷新页面后再试。"]]);
  assert.ok(said.some((line) => line.includes("端侧AI·消费电子") && line.includes("没交上")));
  assert.equal(lines.state().themes.get("auto-20261217-01").owner, "agent");
});

test("a dry run sends nothing; an address is required", async (t) => {
  const asked = [];
  const result = await handOver({ base: "http://127.0.0.1:1", dry: true, fetchImpl: async (url) => { asked.push(url); throw new Error("no"); }, log: () => {} });
  assert.deepEqual(asked, []);
  assert.equal(result.dry, true);
  assert.deepEqual(result.body.decisions.map((d) => [d.kind, d.themeId, d.owner]), HANDOVER.map(({ themeId }) => ["theme.link", themeId, "agent"]));
  assert.equal(result.body.by, "owner");
  await assert.rejects(handOver({ base: "", log: () => {} }), RangeError);
  await assert.rejects(handOver({ base: "file:///etc/passwd", log: () => {} }), RangeError);
});

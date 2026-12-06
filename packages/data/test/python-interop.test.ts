import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStore } from "#data/store.ts";

test("a store written by the Python exporter loads in Node", () => {
  const dir = mkdtempSync(join(tmpdir(), "d1-py-"));
  const r = spawnSync("python3", ["tools/ingest/make_fixture.py", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const store = loadStore(dir);
  assert.deepEqual(store.tradingDays(), ["2026-02-12", "2026-02-13", "2026-02-24"]);
  assert.equal(store.bar("sz000020", "2026-02-13")?.status, "SUSPENDED");
  assert.equal(store.bar("sz000020", "2026-02-13")?.close, 1530);
  assert.equal(store.bar("sh600030", "2026-02-12")?.riskWarning, true);
  assert.equal(store.bar("sh600010", "2026-02-12")?.riskWarning, false);
  assert.equal(store.bar("sh000001", "2026-02-12")?.open, 324513);
  assert.equal(store.availability("2026-02-12"), "BACKFILL");
  assert.equal(store.security("sh000001")?.kind, "INDEX");
});

test("rewriting the same fixture yields the same dataset hash", () => {
  const hashes = [0, 1].map(() => {
    const dir = mkdtempSync(join(tmpdir(), "d1-py-"));
    const r = spawnSync("python3", ["tools/ingest/make_fixture.py", dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return loadStore(dir).datasetHash;
  });
  assert.equal(hashes[0], hashes[1]);
});

test("a failed backfill of an earlier range leaves a store Node still loads", () => {
  const dir = mkdtempSync(join(tmpdir(), "d1-py-"));
  const script = [
    "import sys; sys.path.insert(0, 'tools/ingest')",
    "from pathlib import Path",
    "from export import backfill, DayWriteError",
    "from make_fixture import FakeClient",
    `store = Path(${JSON.stringify(dir)})`,
    "backfill(FakeClient(), store, '2026-02-24', '2026-02-24')",
    "bad = FakeClient(overrides={('sh.600010', '2026-02-13'): {'close': '10.0350'}})",
    "try:\n    backfill(bad, store, '2026-02-12', '2026-02-13')\nexcept DayWriteError:\n    pass",
  ].join("\n");
  const r = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(loadStore(dir).tradingDays(), ["2026-02-12", "2026-02-24"]);
});

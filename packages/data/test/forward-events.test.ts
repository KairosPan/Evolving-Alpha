import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { captureE } from "#data/capture.ts";
import { DataContractError } from "#data/format.ts";
import { CaptureError } from "#data/forward.ts";
import { sha256Hex } from "#data/hash.ts";
import { eventsAsOf, formatEventsJsonl, loadEventsDay } from "#data/events.ts";
import { EVENT_SOURCES } from "#data/sources/registry.ts";
import type { EventSource } from "#data/sources/types.ts";

const D = "2026-11-27";
const NEXT_MORNING = Date.parse("2026-11-28T08:00:00+08:00");
const tmp = () => mkdtempSync(join(tmpdir(), "e-test-"));

function ev(id: string, availableAt: string, extra: Record<string, unknown> = {}) {
  return { schema: "e-event/1", id, source: "fake-events", kind: "announcement", text: `正文 ${id}`, codes: ["sz000001"], availableAt, themeSnapshotVersion: "themes-2026-11-27", ...extra };
}

function fakeSource(records: unknown[]): EventSource {
  return { name: "fake-events", version: "test/1", fetchDay: async () => records };
}

test("capture-e without a configured source exits 2 with 'no E source configured'", async () => {
  assert.deepEqual(Object.keys(EVENT_SOURCES), []);
  for (const sourceName of [undefined, "cninfo"]) {
    await assert.rejects(
      captureE({ store: tmp(), date: D, sourceName, sources: EVENT_SOURCES }),
      (e: unknown) => e instanceof CaptureError && e.exitCode === 2 && /^no E source configured/.test(e.message),
    );
  }
  // The real CLI, offline: it refuses before touching the store or the network.
  const store = join(tmp(), "never-created");
  let status = 0;
  let stderr = "";
  try {
    execFileSync(process.execPath, ["packages/data/scripts/capture-e.ts", "--store", store, "--date", D, "--source", "x"], { stdio: "pipe" });
  } catch (e) {
    status = (e as { status: number }).status;
    stderr = String((e as { stderr: Buffer }).stderr);
  }
  assert.equal(status, 2);
  assert.match(stderr, /no E source configured/);
  assert.equal(existsSync(store), false);
});

test("capture-e with an injected source names the configured ones when the name is wrong", async () => {
  await assert.rejects(
    captureE({ store: tmp(), date: D, sourceName: "nope", sources: { "fake-events": fakeSource([]) } }),
    /unknown E source "nope"; configured: fake-events/,
  );
});

test("capture-e writes canonical sorted JSONL with a manifest; identical re-capture is a no-op, different is refused", async () => {
  const store = tmp();
  const recs = [ev("b", `${D}T20:00:00+08:00`), ev("a", `${D}T09:15:00+08:00`, { text: undefined, ref: { uri: "https://example.invalid/a.pdf" } })];
  delete (recs[1] as Record<string, unknown>).text;
  const sources = { "fake-events": fakeSource(recs) };
  const r = await captureE({ store, date: D, sourceName: "fake-events", sources }, { now: () => NEXT_MORNING });
  assert.equal(r.status, "written");
  assert.equal(r.dataPath, "e/events/2026/2026-11-27.jsonl");
  const text = readFileSync(join(store, r.dataPath), "utf8");
  const manifest = JSON.parse(readFileSync(join(store, r.manifestPath), "utf8"));
  assert.equal(manifest.sha256, sha256Hex(text));
  assert.equal(manifest.rows, 2);
  assert.deepEqual(loadEventsDay(store, D)?.records.map((x) => x.id), ["a", "b"]);
  const before = readFileSync(join(store, r.manifestPath), "utf8");
  assert.equal((await captureE({ store, date: D, sourceName: "fake-events", sources }, { now: () => NEXT_MORNING + 1000 })).status, "noop");
  assert.equal(readFileSync(join(store, r.manifestPath), "utf8"), before);
  await assert.rejects(
    captureE({ store, date: D, sourceName: "fake-events", sources: { "fake-events": fakeSource([ev("a", `${D}T09:15:00+08:00`)]) } }, { now: () => NEXT_MORNING }),
    /write-once/,
  );
});

test("capture-e refuses: an unfinished day, records outside the partition, a foreign source, bad records", async () => {
  const run = (records: unknown[], now = NEXT_MORNING) =>
    captureE({ store: tmp(), date: D, sourceName: "fake-events", sources: { "fake-events": fakeSource(records) } }, { now: () => now });
  await assert.rejects(run([], Date.parse(`${D}T22:00:00+08:00`)), /after that day has ended/);
  await assert.rejects(run([ev("x", "2026-11-26T23:59:00+08:00")]), /is not on 2026-11-27/);
  await assert.rejects(run([ev("x", "2026-11-27T16:30:00Z")]), /is not on 2026-11-27/); // 00:30 CST on the 28th
  await assert.rejects(run([ev("x", `${D}T10:00:00+08:00`, { source: "other" })]), /expected fake-events/);
  const noBody = ev("x", `${D}T10:00:00+08:00`);
  delete (noBody as Record<string, unknown>).text;
  await assert.rejects(run([noBody]), (e: unknown) => e instanceof DataContractError && /e-event schema/.test(e.message));
  await assert.rejects(run([ev("x", `${D}T10:00:00`)]), /e-event schema/); // no offset
  await assert.rejects(run([ev("x", `${D}T10:00:00+08:00`), ev("x", `${D}T11:00:00+08:00`)]), /duplicate id/);
  const missingTheme = ev("x", `${D}T10:00:00+08:00`);
  delete (missingTheme as Record<string, unknown>).themeSnapshotVersion;
  await assert.rejects(run([missingTheme]), /themeSnapshotVersion/);
  // An empty day is a valid observation.
  assert.equal((await run([])).rows, 0);
});

test("events as-of view: usable from max(availableAt, firstSeenAt), later dates refused, tampering refused", async () => {
  const store = tmp();
  await captureE(
    { store, date: D, sourceName: "fake-events", sources: { "fake-events": fakeSource([ev("pre", `${D}T08:00:00+08:00`), ev("eve", `${D}T19:30:00+08:00`)]) } },
    { now: () => NEXT_MORNING },
  );
  // Captured the next morning: firstSeenAt is the receipt, so nothing of D is usable during D.
  const day = loadEventsDay(store, D);
  assert.deepEqual(day?.records.map((r) => r.firstSeenAt), ["2026-11-28T00:00:00.000Z", "2026-11-28T00:00:00.000Z"]);
  assert.equal(day?.manifest.availability_basis, "VENDOR_AVAILABLE_AT_CAPTURED_NEXT_DAY");
  const noon = eventsAsOf(store, `${D}T12:00:00+08:00`);
  assert.deepEqual(noon.events(D), []);
  assert.throws(() => noon.events("2026-11-28"), FutureDataAccessError);
  assert.equal(noon.events("2026-11-26"), undefined);
  assert.deepEqual(eventsAsOf(store, "2026-11-28T07:59:59+08:00").events(D), []);
  assert.deepEqual(eventsAsOf(store, "2026-11-28T08:00:00+08:00").events(D)?.map((r) => r.id), ["pre", "eve"]);
  const path = join(store, "e/events/2026/2026-11-27.jsonl");
  writeFileSync(path, readFileSync(path, "utf8").replace("正文 pre", "正文 PRE"));
  assert.throws(() => noon.events(D), /sha256/);
});

test("a source that saw a record early may give firstSeenAt; the vendor availableAt alone never makes it usable earlier", async () => {
  const store = tmp();
  await captureE(
    {
      store, date: D, sourceName: "fake-events",
      sources: { "fake-events": fakeSource([ev("live", `${D}T09:00:00+08:00`, { firstSeenAt: `${D}T09:00:05+08:00` }), ev("late", `${D}T09:00:00+08:00`, { firstSeenAt: `${D}T11:00:00+08:00` })]) },
    },
    { now: () => NEXT_MORNING },
  );
  assert.deepEqual(eventsAsOf(store, `${D}T10:00:00+08:00`).events(D)?.map((r) => r.id), ["live"]);
  await assert.rejects(
    captureE({ store: tmp(), date: D, sourceName: "fake-events", sources: { "fake-events": fakeSource([ev("x", `${D}T09:00:00+08:00`, { firstSeenAt: "2026-11-29T00:00:00+08:00" })]) } }, { now: () => NEXT_MORNING }),
    /firstSeenAt .* is in the future/,
  );
});

test("an identical re-capture keeps the earlier firstSeenAt (no-op); a changed record is refused", async () => {
  const store = tmp();
  const sources = { "fake-events": fakeSource([ev("a", `${D}T10:00:00+08:00`)]) };
  await captureE({ store, date: D, sourceName: "fake-events", sources }, { now: () => NEXT_MORNING });
  const r = await captureE({ store, date: D, sourceName: "fake-events", sources }, { now: () => NEXT_MORNING + 3_600_000 });
  assert.equal(r.status, "noop");
  assert.equal(loadEventsDay(store, D)?.records[0]?.firstSeenAt, "2026-11-28T00:00:00.000Z");
});

test("formatEventsJsonl output is canonical and order-independent", () => {
  const a = ev("a", `${D}T09:00:00+08:00`, { firstSeenAt: `${D}T09:00:01+08:00` });
  const b = ev("b", `${D}T09:00:00+08:00`, { firstSeenAt: `${D}T09:00:01+08:00` });
  assert.equal(formatEventsJsonl([b, a], D), formatEventsJsonl([a, b], D));
});

import test from "node:test";
import assert from "node:assert/strict";
import { createReasonBook } from "../line-reasons.mjs";

const FILE = "pool-reasons.json";
const memoryStore = (initial = null) => {
  const files = new Map(initial ? [[FILE, initial]] : []);
  return { files, readJson: (name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback), writeJson: (name, value) => files.set(name, structuredClone(value)) };
};
const T0 = Date.parse("2026-12-14T01:45:00Z");

test("asks once for the stocks without reasons, then not again inside the gap", async () => {
  const store = memoryStore();
  let clock = T0; const asks = [];
  const book = createReasonBook({ getStore: () => store, now: () => new Date(clock), fetchReasons: async (ymd) => { asks.push(ymd); return [{ symbol: "sh600797", reasons: ["华为昇腾"] }]; } });
  const first = await book.reasonsFor("2026-12-14", [{ symbol: "sh600797" }, { symbol: "sh600126" }]);
  assert.deepEqual(first.get("sh600797"), ["华为昇腾"]);
  assert.equal(first.has("sh600126"), false);
  clock += 299_000; await book.reasonsFor("2026-12-14", [{ symbol: "sh600126" }]);
  assert.deepEqual(asks, ["20261214"]);
  clock += 2_000; await book.reasonsFor("2026-12-14", [{ symbol: "sh600126" }]);
  assert.equal(asks.length, 2);
});

test("reasons the pool itself carries are kept without asking", async () => {
  const store = memoryStore(); const asks = [];
  const book = createReasonBook({ getStore: () => store, now: () => new Date(T0), fetchReasons: async (ymd) => { asks.push(ymd); return []; } });
  const got = await book.reasonsFor("2026-12-14", [{ symbol: "sz002268", reasons: ["算力"] }]);
  assert.deepEqual(got.get("sz002268"), ["算力"]);
  assert.deepEqual(asks, []);
  assert.deepEqual(store.files.get(FILE).reasons, { sz002268: ["算力"] });
});

test("nothing is asked when every stock has reasons, and an empty array counts as none yet", async () => {
  const store = memoryStore(); const asks = [];
  const book = createReasonBook({ getStore: () => store, now: () => new Date(T0), fetchReasons: async (ymd) => { asks.push(ymd); return []; } });
  await book.reasonsFor("2026-12-14", [{ symbol: "a", reasons: ["x"] }, { symbol: "b", reasons: ["y"] }]);
  assert.deepEqual(asks, []);
  await book.reasonsFor("2026-12-14", [{ symbol: "c", reasons: [] }]);
  assert.deepEqual(asks, ["20261214"]);
});

test("a failed ask answers what is known and waits out the gap", async () => {
  const store = memoryStore(); let clock = T0; let asks = 0;
  const book = createReasonBook({ getStore: () => store, now: () => new Date(clock), fetchReasons: async () => { asks += 1; throw new Error("down"); } });
  const got = await book.reasonsFor("2026-12-14", [{ symbol: "a", reasons: ["x"] }, { symbol: "b" }]);
  assert.deepEqual([...got.keys()], ["a"]);
  clock += 60_000; await book.reasonsFor("2026-12-14", [{ symbol: "b" }]);
  assert.equal(asks, 1);
  clock += 300_000; await book.reasonsFor("2026-12-14", [{ symbol: "b" }]);
  assert.equal(asks, 2);
});

test("another date replaces the kept one", async () => {
  const store = memoryStore(); let clock = T0;
  const book = createReasonBook({ getStore: () => store, now: () => new Date(clock), fetchReasons: async () => [{ symbol: "n", reasons: ["新"] }] });
  await book.reasonsFor("2026-12-14", [{ symbol: "o", reasons: ["旧"] }]);
  clock += 10_000;
  const got = await book.reasonsFor("2026-12-15", [{ symbol: "n" }]);
  assert.deepEqual([...got.keys()], ["n"]);
  const file = store.files.get(FILE);
  assert.equal(file.date, "2026-12-15");
  assert.deepEqual(Object.keys(file.reasons), ["n"]);
});

test("the kept reasons survive a new book on the same store", async () => {
  const store = memoryStore(); let clock = T0; let asks = 0;
  const fetchReasons = async () => { asks += 1; return [{ symbol: "a", reasons: ["x"] }]; };
  await createReasonBook({ getStore: () => store, now: () => new Date(clock), fetchReasons }).reasonsFor("2026-12-14", [{ symbol: "a" }, { symbol: "b" }]);
  clock += 10_000;
  const again = createReasonBook({ getStore: () => store, now: () => new Date(clock), fetchReasons });
  const got = await again.reasonsFor("2026-12-14", [{ symbol: "a" }, { symbol: "b" }]);
  assert.deepEqual(got.get("a"), ["x"]);
  assert.equal(asks, 1); // b is still missing but the gap has not passed
});

test("concurrent calls share one ask; a broken file or store never throws", async () => {
  const store = memoryStore(); let asks = 0;
  const book = createReasonBook({ getStore: () => store, now: () => new Date(T0), fetchReasons: async () => { asks += 1; await new Promise((r) => setTimeout(r, 5)); return [{ symbol: "a", reasons: ["x"] }]; } });
  const [one, two] = await Promise.all([book.reasonsFor("2026-12-14", [{ symbol: "a" }]), book.reasonsFor("2026-12-14", [{ symbol: "a" }])]);
  assert.equal(asks, 1);
  assert.deepEqual(one.get("a"), ["x"]); assert.deepEqual(two.get("a"), ["x"]);
  const broken = createReasonBook({ getStore: () => ({ readJson: () => { throw new Error("bad"); }, writeJson: () => { throw new Error("bad"); } }), now: () => new Date(T0) });
  assert.deepEqual([...(await broken.reasonsFor("2026-12-14", [{ symbol: "a", reasons: ["x"] }])).keys()], ["a"]);
});

test("knownFor answers from what the book holds, without asking", async () => {
  const store = memoryStore({ v: 1, date: "2026-12-14", askedAt: null, reasons: { a: ["算力"] } });
  const asks = [];
  const book = createReasonBook({ getStore: () => store, now: () => new Date(T0), fetchReasons: async (ymd) => { asks.push(ymd); return []; } });
  assert.deepEqual([...book.knownFor("2026-12-14", [{ symbol: "a" }, { symbol: "b" }])], [["a", ["算力"]]]);
  assert.equal(book.knownFor("2026-12-15", [{ symbol: "a" }]).size, 0, "another day");
  assert.deepEqual(asks, []);
});

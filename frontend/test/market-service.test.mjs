import test from "node:test";
import assert from "node:assert/strict";
import {
  createMarketService,
  DEFAULT_SYMBOLS,
  validateQuoteSymbols,
  validateSymbols,
} from "../market-service.mjs";

function harness(overrides = {}) {
  let time = Date.parse("2026-09-30T10:00:00+08:00");
  const now = () => new Date(time);
  const session = {
    date: "2026-09-30",
    status: "open",
    label: "交易中",
    expectedQuoteDate: "2026-09-30",
    isOpen: true,
    nextTradingDate: "2026-10-09",
    calendarCoverage: true,
    reason: null,
    source: "test",
  };
  return {
    options: {
      now,
      getMarketSessionImpl: () => ({ ...session }),
      ...overrides,
    },
    session,
    now,
    advance: (ms) => {
      time += ms;
    },
    set: (value) => {
      time = Date.parse(value);
    },
  };
}
function stamp(date) {
  return new Date(date.getTime() + 8 * 3_600_000)
    .toISOString()
    .replace("Z", "+08:00");
}
function quote(symbol, at, changes = {}) {
  return {
    symbol,
    name: `测试-${symbol}`,
    last: 12,
    previousClose: 11,
    open: 11.2,
    high: 12.1,
    low: 11.1,
    change: 1,
    changePercent: 9.09,
    volumeShares: 1200,
    amountCny: 14000,
    quotedAt: stamp(at),
    provider: "tencent",
    kind: "equity",
    ...changes,
  };
}
function daily(symbol, bars) {
  return {
    symbol,
    provider: "tencent",
    adjustment: "qfq",
    bars: bars ?? [
      {
        date: "2026-09-29",
        open: 10,
        close: 11,
        high: 12,
        low: 9,
        volumeShares: 1000,
      },
    ],
  };
}

test("validates, deduplicates and sorts a closed mainboard/index symbol set", () => {
  assert.equal(DEFAULT_SYMBOLS.length, 8);
  assert.deepEqual(validateSymbols("sz000001, sh600519 sz000001"), [
    "sh600519",
    "sz000001",
  ]);
  assert.deepEqual(validateSymbols([" SH600519 "]), ["sh600519"]);
  for (const invalid of [
    "",
    [],
    null,
    1,
    ["https://example.com"],
    ["sz300001"],
    ["sh688001"],
    ["sh000002"],
    ["sh600519?x=1"],
    [123],
  ]) {
    assert.throws(() => validateSymbols(invalid), RangeError);
  }
  assert.throws(
    () =>
      validateSymbols(
        Array.from(
          { length: 21 },
          (_, i) => `sh60${String(i).padStart(4, "0")}`,
        ),
      ),
    RangeError,
  );
  assert.equal(validateSymbols(Array(25).fill("sh600519")).length, 1);
});

test("snapshot coalesces reordered requests and uses 15s TTL", async () => {
  const h = harness();
  let calls = 0;
  let release;
  const service = createMarketService({
    ...h.options,
    fetchQuotesImpl: async (symbols) => {
      calls += 1;
      if (calls === 1)
        await new Promise((resolve) => {
          release = resolve;
        });
      return symbols.map((symbol) => quote(symbol, h.now()));
    },
  });
  const first = service.snapshot(["sz000001", "sh600519"]);
  const second = service.snapshot(["sh600519", "sz000001", "sz000001"]);
  assert.equal(calls, 1);
  release();
  const results = await Promise.all([first, second]);
  assert.ok(results.every((result) => result.cache.state === "fresh"));
  assert.deepEqual(
    results[0].quotes.map((q) => q.symbol),
    ["sh600519", "sz000001"],
  );
  assert.equal(
    (await service.snapshot("sh600519,sz000001")).cache.state,
    "cached",
  );
  h.advance(15_000);
  assert.equal(
    (await service.snapshot("sz000001,sh600519")).cache.state,
    "fresh",
  );
  assert.equal(calls, 2);
});

test("fixed yang sample includes the core and excludes delayed, prior-day and incomplete quotes", async () => {
  const h = harness();
  let calls = 0;
  const service = createMarketService({
    ...h.options,
    fetchQuotesImpl: async (symbols) => {
      assert.equal(symbols.length, 10);
      assert.ok(symbols.includes("sz300739"));
      if (++calls > 1) throw new Error("upstream unavailable");
      return [
        quote("sz002242", h.now(), { changePercent: -10 }),
        quote("sz300739", h.now(), { changePercent: 4 }),
        quote("sz001317", h.now(), { changePercent: 0 }),
        quote("sz002086", new Date(h.now().getTime() - 121_000)),
        quote("sh600261", new Date("2026-09-29T15:00:00+08:00")),
        quote("sz002708", h.now(), { changePercent: null }),
      ];
    },
  });
  await assert.rejects(service.snapshot("sz300739"), RangeError);
  const data = await service.yangQuotes();
  assert.equal(data.coreSymbol, "sz002242");
  assert.equal(data.quotedAt, stamp(h.now()));
  assert.deepEqual(data.breadth, { valid: 3, total: 10, up: 1, down: 1, flat: 1, averageChangePercent: -2 });
  assert.equal(data.members.find((m) => m.symbol === "sz002086").last, null);
  assert.equal(data.members.find((m) => m.symbol === "sz002708").qualityLabel, "涨跌数据缺失");
  assert.equal((await service.yangQuotes()).cache.state, "cached");
  h.advance(16_000);
  const stale = await service.yangQuotes();
  assert.equal(stale.cache.state, "stale");
  assert.equal(stale.breadth.valid, 0);
  assert.equal(stale.breadth.averageChangePercent, null);
  assert.ok(stale.members.every((m) => m.last === null));
});

test("failure retains cache with stale qualities and enforces a 10s retry floor", async () => {
  const h = harness();
  let calls = 0;
  const service = createMarketService({
    ...h.options,
    retryDelayMs: 1,
    fetchQuotesImpl: async (symbols) => {
      calls += 1;
      if (calls > 1)
        throw new Error("private-token=secret\n at upstream-stack");
      return symbols.map((symbol) => quote(symbol, h.now()));
    },
  });
  const first = await service.snapshot("sh600519");
  h.advance(15_000);
  const failed = await service.snapshot("sh600519");
  assert.equal(failed.cache.state, "stale");
  assert.equal(failed.quotes[0].quality, "stale");
  assert.equal(failed.receivedAt, first.receivedAt);
  assert.equal(failed.cache.ageMs, 15_000);
  assert.doesNotMatch(JSON.stringify(failed), /secret|upstream-stack/);
  h.advance(9_999);
  await service.snapshot("sh600519");
  assert.equal(calls, 2);
  h.advance(1);
  await service.snapshot("sh600519");
  assert.equal(calls, 3);
});

test("empty data is unavailable; partial responses preserve missing requested symbols", async () => {
  const h = harness();
  let calls = 0;
  const empty = createMarketService({
    ...h.options,
    fetchQuotesImpl: async () => {
      calls += 1;
      return [];
    },
  });
  const result = await empty.snapshot("sh600519,sz000001");
  assert.equal(result.cache.state, "unavailable");
  assert.equal(result.receivedAt, null);
  assert.equal(result.cache.ageMs, null);
  assert.equal(result.quotes.length, 2);
  assert.ok(
    result.quotes.every((q) => q.last === null && q.quality === "missing"),
  );
  await empty.snapshot("sh600519,sz000001");
  assert.equal(calls, 1);
  const partial = createMarketService({
    ...h.options,
    fetchQuotesImpl: async () => [
      quote("sh600519", h.now(), { previousClose: null, volumeShares: null }),
    ],
  });
  const mixed = await partial.snapshot("sh600519,sz000001");
  assert.equal(mixed.cache.state, "fresh");
  assert.equal(mixed.quotes[0].quality, "current");
  assert.ok(mixed.quotes[0].validity.missingFields.includes("previousClose"));
  assert.equal(mixed.quotes[1].quality, "missing");
});

test("provider empty quote objects are unavailable without cache and respect retry cooldown", async () => {
  const h = harness();
  let calls = 0;
  const service = createMarketService({
    ...h.options,
    fetchQuotesImpl: async (symbols) => {
      calls += 1;
      return symbols.map((symbol) => ({
        symbol,
        name: symbol,
        last: null,
        quotedAt: null,
        provider: "tencent",
      }));
    },
  });
  const result = await service.snapshot("sh600519,sz000001");
  assert.equal(result.cache.state, "unavailable");
  assert.equal(result.receivedAt, null);
  assert.ok(
    result.quotes.every((q) => q.last === null && q.quality === "missing"),
  );
  assert.ok(result.error);
  await service.snapshot("sz000001,sh600519");
  assert.equal(calls, 1);
});

test("provider empty quote objects never overwrite previously useful cached quotes", async () => {
  const h = harness();
  let calls = 0;
  const service = createMarketService({
    ...h.options,
    fetchQuotesImpl: async (symbols) => {
      calls += 1;
      return symbols.map((symbol) =>
        calls === 1
          ? quote(symbol, h.now())
          : { symbol, last: null, quotedAt: null },
      );
    },
  });
  const initial = await service.snapshot("sh600519");
  h.advance(15_000);
  const failed = await service.snapshot("sh600519");
  assert.equal(failed.cache.state, "stale");
  assert.equal(failed.quotes[0].last, initial.quotes[0].last);
  assert.equal(failed.quotes[0].quotedAt, initial.quotes[0].quotedAt);
  assert.equal(failed.quotes[0].quality, "stale");
  assert.equal(failed.receivedAt, initial.receivedAt);
  h.advance(9_999);
  await service.snapshot("sh600519");
  assert.equal(calls, 2);
});

test("open-market quality checks stale source time, future time and required fields", async () => {
  const h = harness();
  const cases = [
    [{ quotedAt: stamp(new Date(h.now().getTime() - 121_000)) }, "stale"],
    [{ quotedAt: stamp(new Date(h.now().getTime() + 61_000)) }, "invalid"],
    [{ quotedAt: "2026-09-31T10:00:00+08:00" }, "invalid"],
    [{ quotedAt: "2026-09-30 10:00:00" }, "invalid"],
    [{ quotedAt: null }, "missing"],
    [{ last: null }, "missing"],
    [{ last: -1 }, "invalid"],
    [{ last: Number.NaN }, "invalid"],
  ];
  for (const [changes, expected] of cases) {
    const service = createMarketService({
      ...h.options,
      fetchQuotesImpl: async () => [
        quote("sh600519", h.now(), changes),
        quote("sz000001", h.now()),
      ],
    });
    assert.equal(
      (await service.snapshot("sh600519,sz000001")).quotes[0].quality,
      expected,
      JSON.stringify(changes),
    );
  }
});

test("lunch, after-hours and holiday close quality use expected date, not elapsed wall time", async () => {
  const h = harness();
  h.session.isOpen = false;
  h.session.status = "lunch";
  h.set("2026-09-30T12:45:00+08:00");
  let sourceTime = "2026-09-30T11:30:00+08:00";
  const service = createMarketService({
    ...h.options,
    fetchQuotesImpl: async () => [quote("sh600519", new Date(sourceTime))],
  });
  assert.equal((await service.snapshot("sh600519")).quotes[0].quality, "close");
  h.set("2026-09-30T18:00:00+08:00");
  h.session.status = "postmarket";
  sourceTime = "2026-09-30T15:00:00+08:00";
  assert.equal((await service.snapshot("sh600519")).quotes[0].quality, "close");
  h.set("2026-10-02T10:00:00+08:00");
  h.session.date = "2026-10-02";
  h.session.status = "holiday";
  h.session.expectedQuoteDate = "2026-09-30";
  assert.equal((await service.snapshot("sh600519")).quotes[0].quality, "close");
  h.session.expectedQuoteDate = "2026-10-01";
  assert.equal((await service.snapshot("sh600519")).quotes[0].quality, "stale");
});

test("closed sessions require quotes near the completed session boundary", async () => {
  const cases = [
    ["lunch", "2026-09-30T12:15:00+08:00", "2026-09-30", "09:30:00", "stale"],
    ["lunch", "2026-09-30T12:15:00+08:00", "2026-09-30", "11:27:59", "stale"],
    ["lunch", "2026-09-30T12:15:00+08:00", "2026-09-30", "11:28:00", "close"],
    [
      "postmarket",
      "2026-09-30T18:00:00+08:00",
      "2026-09-30",
      "09:30:00",
      "stale",
    ],
    [
      "postmarket",
      "2026-09-30T18:00:00+08:00",
      "2026-09-30",
      "14:57:59",
      "stale",
    ],
    [
      "postmarket",
      "2026-09-30T18:00:00+08:00",
      "2026-09-30",
      "14:58:00",
      "close",
    ],
    ["holiday", "2026-10-02T10:00:00+08:00", "2026-09-30", "09:30:00", "stale"],
    ["holiday", "2026-10-02T10:00:00+08:00", "2026-09-30", "14:58:00", "close"],
    ["preopen", "2026-09-30T09:00:00+08:00", "2026-09-29", "09:30:00", "stale"],
    ["preopen", "2026-09-30T09:00:00+08:00", "2026-09-29", "14:58:00", "close"],
    ["preopen", "2026-09-30T09:25:00+08:00", "2026-09-30", "09:22:59", "stale"],
    ["preopen", "2026-09-30T09:25:00+08:00", "2026-09-30", "09:23:00", "close"],
    ["preopen", "2026-09-30T09:29:59+08:00", "2026-09-30", "09:25:00", "close"],
  ];
  for (const [
    status,
    nowTime,
    expectedDate,
    sourceClock,
    expectedQuality,
  ] of cases) {
    const h = harness();
    h.set(nowTime);
    Object.assign(h.session, {
      date: nowTime.slice(0, 10),
      status,
      isOpen: false,
      expectedQuoteDate: expectedDate,
    });
    const service = createMarketService({
      ...h.options,
      fetchQuotesImpl: async () => [
        quote("sh600519", new Date(`${expectedDate}T${sourceClock}+08:00`)),
      ],
    });
    const result = await service.snapshot("sh600519");
    assert.equal(
      result.quotes[0].quality,
      expectedQuality,
      `${status} ${sourceClock}`,
    );
    assert.equal(
      result.quotes[0].validity.sessionBoundaryMet,
      expectedQuality === "close",
    );
  }
});

test("cached quotes are reassessed as the session changes", async () => {
  const h = harness();
  h.set("2026-09-30T12:59:59+08:00");
  h.session.isOpen = false;
  h.session.status = "lunch";
  let calls = 0;
  const service = createMarketService({
    ...h.options,
    fetchQuotesImpl: async () => {
      calls += 1;
      return [quote("sh600519", new Date("2026-09-30T11:30:00+08:00"))];
    },
  });
  assert.equal((await service.snapshot("sh600519")).quotes[0].quality, "close");
  h.advance(1_000);
  h.session.isOpen = true;
  const result = await service.snapshot("sh600519");
  assert.equal(result.cache.state, "cached");
  assert.equal(result.quotes[0].quality, "stale");
  assert.equal(calls, 1);
});

test("history coalesces, uses a 5min cache and retains only real validated bars on failure", async () => {
  const h = harness();
  let calls = 0;
  let release;
  const service = createMarketService({
    ...h.options,
    fetchDailyBarsImpl: async (symbol) => {
      calls += 1;
      if (calls > 1) throw new Error("secret history stack");
      await new Promise((resolve) => {
        release = resolve;
      });
      return daily(symbol, [
        {
          date: "2026-09-29",
          open: 10,
          close: 11,
          high: 12,
          low: 9,
          volumeShares: 1000,
        },
        {
          date: "2026-09-28",
          open: 9,
          close: 10,
          high: 11,
          low: 8,
          volumeShares: 900,
        },
        {
          date: "2026-09-27",
          open: 8,
          close: 20,
          high: 10,
          low: 7,
          volumeShares: 700,
        },
      ]);
    },
  });
  const first = service.history("sh600519");
  const second = service.history("sh600519");
  assert.equal(calls, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.bars.length, 2);
  assert.deepEqual(
    a.bars.map((bar) => bar.date),
    ["2026-09-28", "2026-09-29"],
  );
  assert.equal(b.cache.state, "fresh");
  a.bars[0].close = 999;
  assert.equal((await service.history("sh600519")).bars[0].close, 10);
  h.advance(300_000);
  const failed = await service.history("sh600519");
  assert.equal(failed.cache.state, "stale");
  assert.equal(failed.bars.length, 2);
  assert.doesNotMatch(JSON.stringify(failed), /secret|stack/);
  await service.history("sh600519");
  assert.equal(calls, 2);
  const empty = createMarketService({
    ...h.options,
    fetchDailyBarsImpl: async (symbol) => daily(symbol, []),
  });
  const none = await empty.history("sz000001");
  assert.equal(none.cache.state, "unavailable");
  assert.deepEqual(none.bars, []);
  assert.equal(none.adjustment, null);
  await assert.rejects(service.history("sh600519,sz000001"), RangeError);
  await assert.rejects(service.history("https://example.com"), RangeError);
});

test("LRU capacity is bounded and failure cooldowns cannot be evicted to force retries", async () => {
  const h = harness();
  let calls = 0;
  const service = createMarketService({
    ...h.options,
    maxCacheEntries: 2,
    fetchQuotesImpl: async (symbols) => {
      calls += 1;
      return symbols.map((symbol) => quote(symbol, h.now()));
    },
  });
  await service.snapshot("sh600001");
  await service.snapshot("sh600002");
  await service.snapshot("sh600003");
  await service.snapshot("sh600001");
  assert.equal(calls, 4);
  let failures = 0;
  const guarded = createMarketService({
    ...h.options,
    maxCacheEntries: 1,
    fetchQuotesImpl: async () => {
      failures += 1;
      throw new Error("offline");
    },
  });
  await guarded.snapshot("sh600001");
  const busy = await guarded.snapshot("sh600002");
  assert.equal(busy.cache.state, "unavailable");
  await guarded.snapshot("sh600001");
  assert.equal(failures, 1);
});

test("quotes() admits STAR and ChiNext codes while snapshot() stays main-board only", async () => {
  const seen = [];
  const service = createMarketService({ fetchQuotesImpl: async (symbols) => { seen.push(symbols); return []; }, now: () => new Date("2026-12-04T10:00:00+08:00") });
  await service.quotes(["sh688836", "sz300750"]);
  assert.deepEqual(seen[0], ["sh688836", "sz300750"]);
  // Sixty codes are one request to the source, not three.
  await service.quotes(Array.from({ length: 60 }, (_, i) => `sz00${String(1000 + i)}`));
  assert.deepEqual(seen.map((symbols) => symbols.length), [2, 60]);
  await assert.rejects(() => service.snapshot(["sh688836"]), RangeError);
  await assert.rejects(() => service.quotes(["bj830001"]), RangeError);
});

test("validateQuoteSymbols trims, dedupes and sorts, needs input and caps at the hundred one request can carry", () => {
  assert.deepEqual(validateQuoteSymbols([" SZ300750 ", "sh688836", "sh000001", "sz300750"]), ["sh000001", "sh688836", "sz300750"]);
  assert.deepEqual(validateQuoteSymbols("sz002242,sh600261"), ["sh600261", "sz002242"]);
  const codes = (count) => Array.from({ length: count }, (_, i) => `sh60${String(i).padStart(4, "0")}`);
  assert.equal(validateQuoteSymbols(codes(100)).length, 100);
  assert.throws(() => validateQuoteSymbols(codes(101)), RangeError);
  assert.throws(() => validateQuoteSymbols([]), RangeError);
  assert.throws(() => validateQuoteSymbols(), RangeError);
  assert.throws(() => validateQuoteSymbols(["sz200001"]), RangeError);
});

test("history of a ChiNext or STAR code only when the caller says it is on a theme's list", async () => {
  const h = harness();
  const asked = [];
  const service = createMarketService({
    ...h.options,
    fetchDailyBarsImpl: async (symbol) => {
      asked.push(symbol);
      return daily(symbol, [{ date: "2026-09-29", open: 10, close: 11, high: 12, low: 9, volumeShares: 1000 }]);
    },
  });
  // By default the main board only, as for AI analysis.
  await assert.rejects(service.history("sz300308"), RangeError);
  await assert.rejects(service.history("sh688008"), RangeError);
  assert.deepEqual(asked, []);
  for (const symbol of ["sz300308", "sh688008", "sh600519"]) {
    const result = await service.history(symbol, { listed: true });
    assert.deepEqual([result.symbol, result.bars.length], [symbol, 1]);
  }
  assert.deepEqual(asked, ["sz300308", "sh688008", "sh600519"]);
  // Still one code of the four boards: an index-like or Beijing code is not one.
  await assert.rejects(service.history("bj830799", { listed: true }), RangeError);
  await assert.rejects(service.history("sz300308,sh688008", { listed: true }), RangeError);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  parseTencentQuotes,
  fetchQuotes,
  parseTencentKlines,
  fetchDailyBars,
} from "../market-provider.mjs";

// Synthetic protocol fixtures: no network response or market prices are persisted in tests.
function quote(symbol = "sz000001", overrides = {}) {
  const fields = Array(55).fill("");
  Object.assign(fields, {
    0: "51",
    1: "测试股份",
    2: symbol.slice(2),
    3: "12.50",
    4: "12.00",
    5: "12.10",
    6: "123.45",
    30: "20260930150000",
    31: "0.50",
    32: "4.17",
    33: "12.60",
    34: "11.90",
    37: "15.25",
    ...overrides,
  });
  return `v_${symbol}="${fields.join("~")}";`;
}

function kline(
  symbol,
  key = "qfqday",
  rows = [["2026-09-30", "12.1", "12.5", "12.6", "11.9", "123.45"]],
) {
  return { code: 0, data: { [symbol]: { [key]: rows } } };
}

test("quotes preserve provider fields, signed changes, currency/volume units and Chinese names", () => {
  const [q] = parseTencentQuotes(quote());
  assert.deepEqual(q, {
    symbol: "sz000001",
    name: "测试股份",
    last: 12.5,
    previousClose: 12,
    open: 12.1,
    high: 12.6,
    low: 11.9,
    change: 0.5,
    changePercent: 4.17,
    volumeShares: 12345,
    amountCny: 152500,
    quotedAt: "2026-09-30T15:00:00+08:00",
    provider: "tencent",
    kind: "equity",
  });
  const [falling] = parseTencentQuotes(
    quote("sh000001", { 31: "-1.2", 32: "-0.1" }),
  );
  assert.equal(falling.kind, "index");
  assert.equal(falling.change, -1.2);
  assert.equal(falling.changePercent, -0.1);
  assert.equal(parseTencentQuotes(quote("sz399006"))[0].kind, "index");
});

test("requested order and filtering are stable; absent quotes are null rather than fabricated zeros", () => {
  const result = parseTencentQuotes(
    `${quote("sh600519")}\n${quote("sz000001")}`,
    ["sz000001", "sz000333", "sz000001"],
  );
  assert.deepEqual(
    result.map((q) => q.symbol),
    ["sz000001", "sz000333"],
  );
  for (const field of [
    "name",
    "last",
    "open",
    "volumeShares",
    "amountCny",
    "quotedAt",
  ]) {
    assert.equal(result[1][field], null);
  }
  assert.deepEqual(parseTencentQuotes(""), []);
  assert.equal(
    parseTencentQuotes('v_pv_none_match="1";', ["sh600519"])[0].last,
    null,
  );
  assert.equal(
    parseTencentQuotes(quote("sh600519", { 2: "000001" }), ["sh600519"])[0]
      .last,
    null,
  );
});

test("missing fields, malformed numbers and zero suspension prices remain null; actual zero volume remains zero", () => {
  const [q] = parseTencentQuotes(
    quote("sz000001", {
      3: "0",
      4: "",
      5: "--",
      6: "0",
      31: "NaN",
      32: "Infinity",
      33: "-1",
      34: "12abc",
      37: "0",
    }),
  );
  for (const field of [
    "last",
    "previousClose",
    "open",
    "high",
    "low",
    "change",
    "changePercent",
  ])
    assert.equal(q[field], null);
  assert.equal(q.volumeShares, 0);
  assert.equal(q.amountCny, 0);
  assert.equal(
    parseTencentQuotes(quote("sz000001", { 6: "", 37: "--" }))[0].volumeShares,
    null,
  );
  assert.equal(
    parseTencentQuotes(
      quote("sz000001", { 6: "-1", 37: "99999999999999999999" }),
    )[0].amountCny,
    null,
  );
});

test("provider timestamps validate calendar dates and time bounds without using the fetch clock", () => {
  for (const invalid of [
    "",
    "0",
    "20260230120000",
    "20261301120000",
    "20260930240000",
    "20260930126000",
    "20260930125960",
  ]) {
    assert.equal(
      parseTencentQuotes(quote("sz000001", { 30: invalid }))[0].quotedAt,
      null,
      invalid,
    );
  }
  assert.equal(
    parseTencentQuotes(quote("sz000001", { 30: "20240229123456" }))[0].quotedAt,
    "2024-02-29T12:34:56+08:00",
  );
});

test("quote and kline parsers do not execute provider-supplied JavaScript", () => {
  globalThis.__tencentExecuted = false;
  const attack = `globalThis.__tencentExecuted = true;\n${quote()}`;
  assert.equal(parseTencentQuotes(attack).length, 1);
  assert.equal(globalThis.__tencentExecuted, false);
  assert.throws(() =>
    parseTencentKlines(
      `globalThis.__tencentExecuted = true; ${JSON.stringify(kline("sz000001"))}`,
      "sz000001",
    ),
  );
  assert.equal(globalThis.__tencentExecuted, false);
  delete globalThis.__tencentExecuted;
});

test("all public entry points reject symbol injection before a network request", async () => {
  const fetchImpl = () => {
    assert.fail("invalid symbols must never reach fetch");
  };
  for (const symbol of [
    "SH600519",
    "sh60051",
    "sh600519&x=1",
    "sh600519,sz000001",
    "https://example.com",
    "__proto__",
    null,
  ]) {
    assert.throws(() => parseTencentQuotes("", [symbol]), {
      code: "INVALID_SYMBOL",
    });
    assert.throws(() => parseTencentKlines({}, symbol), {
      code: "INVALID_SYMBOL",
    });
    await assert.rejects(fetchQuotes([symbol], { fetchImpl }), {
      code: "INVALID_SYMBOL",
    });
    await assert.rejects(fetchDailyBars(symbol, { fetchImpl }), {
      code: "INVALID_SYMBOL",
    });
  }
  await assert.rejects(
    fetchQuotes(Array(101).fill("sh600519"), { fetchImpl }),
    { code: "INVALID_SYMBOLS" },
  );
  assert.deepEqual(await fetchQuotes([], { fetchImpl }), []);
});

test("fetchQuotes decodes GBK Chinese bytes through GB18030 and uses only the fixed HTTPS endpoint", async () => {
  // 测试 in GBK. Keep the ASCII protocol around these bytes independent of UTF-8 fixtures.
  const ascii = quote("sz000001", { 1: "NAME" });
  const [before, after] = ascii.split("NAME");
  const bytes = Buffer.concat([
    Buffer.from(before),
    Buffer.from([0xb2, 0xe2, 0xca, 0xd4]),
    Buffer.from(after),
  ]);
  const result = await fetchQuotes(["sz000001", "sz000001"], {
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://qt.gtimg.cn/q=sz000001");
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      return new Response(bytes);
    },
  });
  assert.equal(result[0].name, "测试");
  assert.equal(result[0].quotedAt, "2026-09-30T15:00:00+08:00");
});

test("STAR daily bars already count shares: only the other boards convert lots", () => {
  // 澜起科技 2026-12-10: 28,710,004 shares traded (turnover / price); Tencent's column says the same.
  const star = kline("sh688008", "qfqday", [["2026-12-10", "150.28", "147.40", "153.23", "145.78", "28710004.000"]]);
  assert.equal(parseTencentKlines(star, "sh688008").bars[0].volumeShares, 28710004);
  // 中际旭创 the same day: 388,672 lots.
  const chinext = kline("sz300308", "qfqday", [["2026-12-10", "410.30", "413.55", "428.08", "408.10", "388672.000"]]);
  assert.equal(parseTencentKlines(chinext, "sz300308").bars[0].volumeShares, 38867200);
});

test("invalid GB18030 bytes are rejected rather than displayed with replacement characters", async () => {
  await assert.rejects(
    fetchQuotes(["sh600519"], {
      fetchImpl: async () => new Response(Uint8Array.of(0x81)),
    }),
    { code: "INVALID_ENCODING" },
  );
});

test("daily bars prefer qfqday, preserve OHLC order and convert lots to shares", () => {
  const payload = kline("sh600519");
  payload.data.sh600519.day = [["2026-09-30", "99", "99", "99", "99", "99"]];
  assert.deepEqual(parseTencentKlines(JSON.stringify(payload), "sh600519"), {
    symbol: "sh600519",
    adjustment: "qfq",
    provider: "tencent",
    bars: [
      {
        date: "2026-09-30",
        open: 12.1,
        close: 12.5,
        high: 12.6,
        low: 11.9,
        volumeShares: 12345,
      },
    ],
  });
  assert.equal(
    parseTencentKlines(kline("sh000001", "day"), "sh000001").adjustment,
    "none",
  );
});

test("daily bars sort/deduplicate dates, reject invalid dates and retain missing values as null", () => {
  const parsed = parseTencentKlines(
    kline("sh000001", "day", [
      ["2026-09-30", "10", "11", "12", "9", "100"],
      ["2026-09-29", "0", "--", "-2", "NaN", ""],
      ["2026-02-30", "10", "11", "12", "9", "100"],
      ["2026-09-30", "10", "11.5", "12", "9", "0"],
      null,
    ]),
    "sh000001",
  );
  assert.deepEqual(
    parsed.bars.map((b) => b.date),
    ["2026-09-29", "2026-09-30"],
  );
  assert.deepEqual(parsed.bars[0], {
    date: "2026-09-29",
    open: null,
    close: null,
    high: null,
    low: null,
    volumeShares: null,
  });
  assert.equal(parsed.bars[1].close, 11.5);
  assert.equal(parsed.bars[1].volumeShares, 0);
});

test("kline empty data is empty; malformed/provider-error responses are rejected", () => {
  assert.deepEqual(
    parseTencentKlines({ code: 0, data: {} }, "sh600519").bars,
    [],
  );
  assert.deepEqual(
    parseTencentKlines(kline("sh600519", "qfqday", []), "sh600519").bars,
    [],
  );
  for (const bad of [
    null,
    {},
    "<html>failure</html>",
    { data: [] },
    { data: { sh600519: "wrong" } },
    { data: { sh600519: { qfqday: {} } } },
  ]) {
    assert.throws(() => parseTencentKlines(bad, "sh600519"), {
      code: "INVALID_RESPONSE",
    });
  }
  assert.throws(() => parseTencentKlines({ code: -1, data: {} }, "sh600519"), {
    code: "PROVIDER_ERROR",
  });
});

test("fetchDailyBars requests 60 daily qfq bars and decodes UTF-8 JSON", async () => {
  const result = await fetchDailyBars("sh000001", {
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://web.ifzq.gtimg.cn");
      assert.equal(parsed.searchParams.get("param"), "sh000001,day,,,60,qfq");
      return new Response(JSON.stringify(kline("sh000001", "day")));
    },
  });
  assert.equal(result.bars.length, 1);
  assert.equal(result.adjustment, "none");
});

test("HTTP and transport errors are not converted into synthetic prices", async () => {
  await assert.rejects(
    fetchQuotes(["sh600519"], {
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    }),
    { code: "PROVIDER_HTTP_ERROR" },
  );
  await assert.rejects(
    fetchDailyBars("sh600519", {
      fetchImpl: async () => {
        throw new Error("connection lost");
      },
    }),
    /connection lost/,
  );
  await assert.rejects(fetchQuotes(["sh600519"], { timeoutMs: 0 }), {
    code: "INVALID_OPTIONS",
  });
});

test("response size is bounded both by headers and while streaming", async () => {
  await assert.rejects(
    fetchQuotes(["sh600519"], {
      fetchImpl: async () =>
        new Response("", { headers: { "content-length": "524289" } }),
    }),
    { code: "RESPONSE_TOO_LARGE" },
  );
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(300000));
      controller.enqueue(new Uint8Array(300000));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    fetchDailyBars("sh600519", { fetchImpl: async () => new Response(body) }),
    { code: "RESPONSE_TOO_LARGE" },
  );
  assert.equal(cancelled, true);
});

test("timeout aborts fetch and rejects even if a fetch implementation ignores abort", async () => {
  let signal;
  await assert.rejects(
    fetchQuotes(["sh600519"], {
      timeoutMs: 15,
      fetchImpl: async (_url, options) => {
        signal = options.signal;
        return new Promise(() => {});
      },
    }),
    { code: "PROVIDER_TIMEOUT" },
  );
  assert.equal(signal.aborted, true);
});

test("timeout includes stalled response bodies and cancels their reader", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    fetchDailyBars("sh600519", {
      timeoutMs: 15,
      fetchImpl: async () => new Response(body),
    }),
    { code: "PROVIDER_TIMEOUT" },
  );
  assert.equal(cancelled, true);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  parseTencentQuotes,
  fetchQuotes,
  parseTencentKlines,
  fetchDailyBars,
  parseTencentBooks,
  fetchQuoteText,
} from "../market-provider.mjs";
import { sample } from "./fixtures/paper-books.mjs";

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
  // A STAR CDR (sh689) is on the same board.
  const cdr = kline("sh689009", "qfqday", [["2026-12-10", "50.00", "51.00", "51.50", "49.90", "3000000.000"]]);
  assert.equal(parseTencentKlines(cdr, "sh689009").bars[0].volumeShares, 3000000);
  // 中际旭创 the same day: 388,672 lots.
  const chinext = kline("sz300308", "qfqday", [["2026-12-10", "410.30", "413.55", "428.08", "408.10", "388672.000"]]);
  assert.equal(parseTencentKlines(chinext, "sz300308").bars[0].volumeShares, 38867200);
});

// Two real quote lines Tencent sent at 2026-12-21 11:31 (Beijing). Its volume column (field 6,
// again in 35 and 36) counts lots on the main board but shares on STAR: amount / (field 6 x price)
// is 99 for 大业股份 (502,453,724 / (416,295 x 12.19)) and 0.99 for 盛邦安全 (604,186,816 /
// (17,709,805 x 34.51)). The five levels count lots on both: 盛邦安全's ask5 of 2 would be 2 shares,
// under STAR's 200-share minimum; at 11:31 another STAR book (sh688498) showed bid1 2, ask1 2.
const REAL_MAIN_1131 = `v_sh603278="1~大业股份~603278~12.19~11.64~11.51~416295~235130~181165~12.19~29~12.18~369~12.17~271~12.16~280~12.15~306~12.20~82~12.21~317~12.22~141~12.23~178~12.24~151~~20261221113047~0.55~4.73~12.50~11.51~12.19/416295/502453724~416295~50245~12.18~-27.22~~12.50~11.51~8.51~41.66~41.66~2.26~12.80~10.48~1.94~386~12.07~-26.89~-309.26~~~1.22~50245.3724~0.0000~0~   A~GP-A~-28.46~4.19~0.00~-8.30~-1.77~19.67~7.38~8.36~4.46~34.25~341759392~341759392~18.17~12.77~341759392~~~26.72~0.08~~CNY~0~___D__F__N~12.28~-444~";`;
const REAL_STAR_1131 = `v_sh688651="1~盛邦安全~688651~34.51~29.77~31.83~17709805~9278961~8430844~34.51~70~34.42~83~34.41~31~34.35~5~34.34~10~34.53~7~34.55~6~34.56~10~34.57~10~34.69~2~~20261221113102~4.74~15.92~35.72~31.00~34.51/17709805/604186816~17709805~60419~37.67~-55.16~~35.72~31.00~15.85~16.23~35.37~4.12~35.72~23.82~2.29~164~34.12~-37.54~-74.41~~~1.93~60418.6816~0.0000~0~A RA~GP-A-KCB~6.54~27.53~0.00~-7.47~-5.61~44.44~15.51~64.26~98.90~48.37~47018051~102492960~70.09~19.37~47018051~~~14.83~-0.83~~CNY~0~___D__F__NY~34.99~-755~100";`;

test("a STAR quote's volume column already counts shares (real 12-21 lines); the main board's counts lots", () => {
  const [main, star] = parseTencentQuotes(`${REAL_MAIN_1131}\n${REAL_STAR_1131}`, ["sh603278", "sh688651"]);
  assert.equal(main.volumeShares, 41_629_500);
  assert.equal(star.volumeShares, 17_709_805);
  assert.equal(star.amountCny, 604_190_000);
  // A STAR CDR (sh689) is on the same board: the same column, the same rule.
  const cdr = REAL_STAR_1131.replace("v_sh688651=", "v_sh689009=").replace("~688651~", "~689009~");
  assert.equal(parseTencentQuotes(cdr, ["sh689009"])[0].volumeShares, 17_709_805);
});

test("a STAR book's volume is shares too; its levels stay lots x 100 (real 12-21 lines)", () => {
  const [main, star] = parseTencentBooks(`${REAL_MAIN_1131}\n${REAL_STAR_1131}`, ["sh603278", "sh688651"]);
  assert.equal(main.volume, 41_629_500);
  assert.equal(main.bids[0].qty, 2_900);
  assert.equal(star.volume, 17_709_805);
  assert.deepEqual(star.bids[0], { price: 3451, qty: 7_000 });
  assert.deepEqual(star.asks[4], { price: 3469, qty: 200 });
  const cdr = REAL_STAR_1131.replace("v_sh688651=", "v_sh689009=").replace("~688651~", "~689009~");
  assert.equal(parseTencentBooks(cdr, ["sh689009"])[0].volume, 17_709_805);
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

const ZERO_LEVELS = Array(5).fill({ price: 0, qty: 0 });

test("books read the five levels, the limits and the turnover from the 12-18 close auction record", () => {
  const [k] = parseTencentBooks(sample("145635"), ["sz000796"]);
  assert.equal(k.name, "凯撒旅业");
  assert.deepEqual([k.last, k.prevClose, k.open, k.high, k.low, k.limitUp, k.limitDown], [338, 307, 322, 338, 318, 338, 276]);
  assert.equal(k.volume, 47_764_800);
  assert.equal(k.turnoverPct, 3.59);
  assert.deepEqual(k.bids.slice(0, 2), [{ price: 338, qty: 32_369_600 }, { price: 337, qty: 499_500 }]);
  assert.deepEqual(k.asks, ZERO_LEVELS);
  assert.equal(k.quotedAt, "2026-12-18T14:56:33+08:00");
  assert.equal(k.quotedMs, Date.parse("2026-12-18T14:56:33+08:00"));
  assert.equal(k.amountYuan, 159_590_000);
});

test("an auction look keeps its 0.00 levels: matched at bid1 and ask1, unmatched at the second level", () => {
  const [k] = parseTencentBooks(sample("145719"), ["sz000796"]);
  assert.deepEqual(k.bids.slice(0, 2), [{ price: 338, qty: 110_200 }, { price: 0, qty: 27_527_000 }]);
  assert.deepEqual(k.asks[0], { price: 338, qty: 110_200 });
  const [s] = parseTencentBooks(sample("145836"), ["sh600376"]);
  assert.deepEqual([s.bids[0], s.asks[1]], [{ price: 367, qty: 3_829_500 }, { price: 0, qty: 39_100 }]);
});

test("the 14:57:00 look and the looks after 15:00 have every level at zero", () => {
  // At 145708 only 凯撒旅业 (SZ, 14:57:00) is all zero; 首开股份 (SH, 14:57:05)
  // already shows its first auction book (preflight ruling M1).
  const [k, s] = parseTencentBooks(sample("145708"), ["sz000796", "sh600376"]);
  assert.deepEqual([k.bids, k.asks], [ZERO_LEVELS, ZERO_LEVELS]);
  assert.deepEqual(s.asks[0], { price: 366, qty: 302_100 });
  const after = parseTencentBooks(sample("150004"), ["sz000796", "sh600376"]);
  for (const book of after) assert.deepEqual([book.bids, book.asks], [ZERO_LEVELS, ZERO_LEVELS]);
  assert.equal(after[0].last, 338);
  assert.equal(after[0].volume, 47_980_800);
});

test("books keep the requested order and a stock that did not come back has null prices and zero levels", () => {
  const books = parseTencentBooks(sample("145635"), ["sh600376", "sz000001", "sz000796"]);
  assert.deepEqual(books.map((b) => b.symbol), ["sh600376", "sz000001", "sz000796"]);
  const missing = books[1];
  for (const key of ["name", "quotedAt", "quotedMs", "last", "prevClose", "open", "high", "low", "limitUp", "limitDown", "volume", "amountYuan", "turnoverPct"])
    assert.equal(missing[key], null, key);
  assert.deepEqual([missing.bids, missing.asks], [ZERO_LEVELS, ZERO_LEVELS]);
});

test("parseTencentQuotes gives exactly the keys it gave before", () => {
  const [k] = parseTencentQuotes(sample("145635"), ["sz000796"]);
  assert.deepEqual(Object.keys(k), [
    "symbol", "name", "last", "previousClose", "open", "high", "low", "change",
    "changePercent", "volumeShares", "amountCny", "quotedAt", "provider", "kind",
  ]);
});

test("fetchQuoteText decodes GB18030 from the fixed quote endpoint", async () => {
  let seen;
  const text = await fetchQuoteText(["sz000001"], {
    fetchImpl: async (url) => {
      seen = url;
      return new Response(new Uint8Array([0xb2, 0xe2, 0xca, 0xd4])); // "测试" in GBK
    },
  });
  assert.equal(seen, "https://qt.gtimg.cn/q=sz000001");
  assert.equal(text, "测试");
});

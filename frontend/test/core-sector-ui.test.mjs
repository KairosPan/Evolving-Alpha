import test from "node:test";
import assert from "node:assert/strict";
import { createCoreSectorUI } from "../core-sector-ui.js";

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const bars = [{ date: "2026-11-05", close: 10 }, { date: "2026-11-06", close: 11 }];
const stock = (symbol, name, extra = {}) => ({ symbol, name, bars, close: 11, changePercent: 10, relativePercent: 8, status: "ok", asOfDate: "2026-11-06", adjustment: "qfq", ...extra });
const data = (date = "2026-11-06", extra = {}) => ({
  date, defaultDate: "2026-11-06", receivedAt: "2026-11-09T00:00:00Z", cache: { state: "fresh" },
  groups: [{ id: "robotics", name: "机器人", index: stock("BKTEST", "机器人指数", { source: "东方财富", adjustment: "none", sourceUrl: "https://example.test/index" }), cores: [stock("sh603278", "大业股份"), stock("sh688836", "宇树科技")], followers: [stock("sz002000", "观察甲"), stock("sz002001", "观察乙", { changePercent: -2, relativePercent: -4 })], breadth: { up: 1, down: 1, flat: 0, valid: 2, total: 2, averageChangePercent: 4 }, universeNote: "样本已剔除核心，不代表全板块" }], warnings: [], ...extra,
});
function fixture(t, handler) {
  const listeners = new Map(), calls = [];
  const globals = {
    document: { addEventListener: (type, fn) => listeners.set(type, fn) },
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => handler(url, options) }; },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  const ui = createCoreSectorUI({ onChange() {} });
  t.after(() => ui.setActive(false));
  return {
    ui, calls,
    click(action, extra = {}) { listeners.get("click")({ target: { closest: () => ({ dataset: { coreSector: action, ...extra } }) } }); },
    date(value) { listeners.get("change")({ target: { matches: () => true, value } }); },
  };
}

test("panel fetches only while active and keeps its review date independent", async (t) => {
  const f = fixture(t, () => data());
  await f.ui.refresh();
  assert.equal(f.calls.length, 0);
  f.ui.setActive(true);
  await settle();
  assert.equal(f.calls[0].url, "/api/market/core-sectors");
  assert.match(f.ui.render(), /当前展示 2026-11-06 收盘数据/);
  assert.match(f.ui.render(), /宇树科技/);
  assert.match(f.ui.render(), /共同交易日/);
  f.date("2026-11-05");
  await settle();
  assert.equal(f.calls.at(-1).url, "/api/market/core-sectors?date=2026-11-05");
  f.click("latest");
  await settle();
  assert.equal(f.calls.at(-1).url, "/api/market/core-sectors");
  f.ui.setActive(false);
  const count = f.calls.length;
  f.click("refresh");
  await f.ui.refresh();
  assert.equal(f.calls.length, count);
  assert.ok(f.calls.every((call) => !call.options.method || call.options.method === "GET"));
});

test("late results cannot replace a newly selected date or update an inactive panel", async (t) => {
  const pending = [];
  const f = fixture(t, () => new Promise((resolve) => pending.push(resolve)));
  f.ui.setActive(true);
  await settle();
  f.date("2026-11-05");
  await settle();
  pending[1](data("2026-11-05"));
  await settle();
  pending[0](data("2026-11-06"));
  await settle();
  assert.match(f.ui.render(), /当前展示 2026-11-05 收盘数据/);
  f.click("refresh");
  await settle();
  f.ui.setActive(false);
  pending[2](data("2026-11-04"));
  await settle();
  assert.match(f.ui.render(), /当前展示 2026-11-05 收盘数据/);
});

test("sample rows exclude the cores, sort by price performance, and escape source content", async (t) => {
  const payload = data();
  payload.groups[0].name = '<img src=x onerror="alert(1)">';
  payload.groups[0].index.sourceUrl = "javascript:alert(1)";
  payload.groups[0].followers.push(stock("sh603278", "核心不应出现在样本表"));
  payload.warnings = ["<script>alert(1)</script>"];
  const f = fixture(t, () => payload);
  f.ui.setActive(true);
  await settle();
  let html = f.ui.render();
  assert.doesNotMatch(html, /<img|<script|href="javascript:|核心不应出现在样本表/);
  assert.match(html, /&lt;script&gt;/);
  assert.ok(html.indexOf("观察甲") < html.indexOf("观察乙"));
  f.click("sort", { sort: "changePercent" });
  html = f.ui.render();
  assert.ok(html.indexOf("观察乙") < html.indexOf("观察甲"));
});

test("comparison refuses a missing target-date index and omits a core with no matching day", async (t) => {
  let payload = data();
  payload.groups[0].index.bars = [bars[0]];
  const f = fixture(t, () => payload);
  f.ui.setActive(true);
  await settle();
  assert.match(f.ui.render(), /所选日期的板块指数缺失/);
  assert.doesNotMatch(f.ui.render(), /class="core-comparison-chart"/);
  payload = data();
  payload.groups[0].cores[1].bars = [bars[0]];
  f.click("refresh");
  await settle();
  assert.match(f.ui.render(), /缺目标日日线的核心未参与对比/);
  assert.match(f.ui.render(), /class="core-comparison-chart"/);
});

test("positive and negative half-way percentage changes round away from zero despite ratio noise", async (t) => {
  const payload = data();
  const fall = (15.22 / 16 - 1) * 100;
  payload.groups[0].followers = [
    stock("sz000678", "襄阳轴承", { changePercent: fall, relativePercent: -fall }),
    stock("sz002000", "观察甲", { changePercent: -fall, relativePercent: fall }),
    stock("sz002001", "观察乙", { changePercent: 4.87499, relativePercent: null }),
  ];
  const f = fixture(t, () => payload);
  f.ui.setActive(true);
  await settle();
  const rows = f.ui.render().split("</tr>");
  const row = (name) => rows.find((text) => text.includes(`<strong>${name}</strong>`));
  assert.match(row("襄阳轴承"), />-4\.88%<\/td><td class="number positive">\+4\.88 pp</);
  assert.match(row("观察甲"), />\+4\.88%<\/td><td class="number negative">-4\.88 pp</);
  assert.match(row("观察乙"), />\+4\.87%<\/td>/);
});

test("custom group opens first, displays its core and sample return, and never draws an index", async (t) => {
  const payload = data();
  const theme = {
    id: "yang", name: "羊字辈", index: null,
    cores: [stock("sz002242", "九阳股份")],
    followers: [stock("sh600261", "阳光照明")],
    sampleBreadth: { up: 2, down: 0, flat: 0, valid: 2, total: 2, averageChangePercent: 7.5 },
    breadth: { up: 1, down: 0, flat: 0, valid: 1, total: 1, averageChangePercent: 5 },
    sampleTrend: [{ date: "2026-11-05", changePercent: 0 }, { date: "2026-11-06", changePercent: 7.5 }],
    sources: [{ label: "观察依据", url: "https://example.test/theme" }],
  };
  payload.groups.unshift(theme);
  const f = fixture(t, () => payload);
  f.ui.setActive(true);
  await settle();
  let html = f.ui.render();
  assert.match(html, /data-group="yang" class="active" aria-pressed="true"/);
  assert.match(html, /core-stock-name">九阳股份/);
  assert.match(html, /样本当日等权涨跌幅/);
  assert.match(html, /\+7\.50%/);
  assert.match(html, /含核心股 · 有效 2 \/ 2 只/);
  assert.match(html, /aria-label="样本与核心股共同交易日的累计涨跌幅"/);
  assert.match(html, /2 股期初等额样本（含核心股）/);
  assert.match(html, /href="https:\/\/example.test\/theme"/);
  assert.doesNotMatch(html, /相对指数|指数来源|板块指数缺失/);
  f.click("group", { group: "robotics" });
  assert.match(f.ui.render(), /相对指数/);
  f.click("sort", { sort: "relativePercent" });
  f.click("group", { group: "yang" });
  assert.match(f.ui.render(), /当日涨跌 ↓/);
  theme.sampleTrend = [];
  f.click("refresh");
  await settle();
  assert.match(f.ui.render(), /仅展示可用核心股/);
  assert.doesNotMatch(f.ui.render(), /期初等额样本/);
  theme.cores[0].bars = [];
  f.click("refresh");
  await settle();
  html = f.ui.render();
  assert.match(html, /核心股日线不足/);
  assert.doesNotMatch(html, /class="core-comparison-chart"/);
});

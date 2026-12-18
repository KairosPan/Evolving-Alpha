import test from "node:test";
import assert from "node:assert/strict";
import { createHoldingsPage, holdingsTabs } from "../holdings-page.js";

// Every pending promise chain finishes before the next macrotask.
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
const HTTP = Symbol("http");
const httpError = (status, body) => ({ [HTTP]: { ok: false, status, json: async () => body } });
const copy = (value) => structuredClone(value);
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const trade = (n, side, symbol, qty, price, tradeDate, extra = {}) =>
  ({ id: uuid(n), kind: "trade", side, symbol, name: symbol, qty, price, tradeDate, recordedAt: "2026-12-04T02:42:00.000Z", voided: false, ...extra });
// The view the first holdings-service test computes: an opening of 160,000 cash,
// three buys, quotes at 10:42 on 2026-12-04 (the quotes carry no real names).
const VIEW = {
  asOf: "2026-12-04T02:42:00.000Z", today: "2026-12-04", resultDate: "2026-12-04",
  empty: false, hasOpening: true, damagedLines: 0, ledgerError: null,
  cash: 98816, cashNegative: false, quoteState: "fresh",
  marketValue: 61676, positionRatio: 0.3842932981083169,
  todayPnl: -344, todayPnlPct: -0.0021388246412494716,
  floatingPnl: 492, floatingPct: 0.008041317991631798,
  incomplete: 0,
  positions: [
    { symbol: "sz002242", name: "sz002242", qty: 500, sellableQty: 500, avgCost: 37.2, last: 35.6, changePercent: -3.7837837837837784,
      floatingPct: -0.04301075268817208, holdDays: 6, boughtToday: false, source: "自己买的", reminders: [] },
    { symbol: "sz002696", name: "sz002696", qty: 1200, sellableQty: 1200, avgCost: 15.52, last: 16.48, changePercent: 1.104294478527601,
      floatingPct: 0.06185567010309284, holdDays: 4, boughtToday: false, source: "自己买的", reminders: [] },
    { symbol: "sh600261", name: "sh600261", qty: 2000, sellableQty: 0, avgCost: 11.98, last: 12.05, changePercent: 0.4166666666666652,
      floatingPct: 0.005843071786310541, holdDays: 0, boughtToday: true, source: "自己买的", reminders: [{ kind: "t1", text: "今天买的，明天才能卖" }] },
  ],
  records: [
    trade(104, "buy", "sh600261", 2000, 11.98, "2026-12-04"),
    trade(103, "buy", "sz002696", 1200, 15.52, "2026-11-30"),
    trade(102, "buy", "sz002242", 500, 37.2, "2026-11-26"),
    { id: uuid(101), kind: "opening", side: null, symbol: null, name: null, qty: null, price: null, tradeDate: null, recordedAt: "2026-12-04T02:42:00.000Z", voided: false },
  ],
};
// Nothing recorded yet, as the brief gives it.
const EMPTY = { empty: true, hasOpening: false, positions: [], records: [], cash: 0, quoteState: "fresh" };
const FIELDS = { "trade-symbol": "002242", "trade-qty": "100", "trade-price": "37.2", "trade-date": "2026-12-04" };
const RECORDED = { record: { id: uuid(900) }, duplicate: false, warnings: [] };
const ERROR_SELLABLE = { error: { code: "INSUFFICIENT_SELLABLE", message: "可卖数量不够：今天买的明天才能卖。" } };

const unescape = (text) => text.replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[name]);

// The page in a fake shell. As in the real shell, every onChange re-renders the
// page (pass `onChange` to model a shell that has not re-rendered yet), and the
// form controls follow the markup: after each render a control holds what its
// rendered value says, unless the test typed into it (or set it up through
// `fields`) since the render before.
function fixture(t, handler, { fields = {}, ...options } = {}) {
  const listeners = new Map(), calls = [], toasts = [], elements = {};
  for (const [id, value] of Object.entries(fields)) elements[`#${id}`] = { id, value, typed: true };
  function follow(html) {
    const shown = [...html.matchAll(/<input id="([\w-]+)"[^>]*? value="([^"]*)"/g), ...html.matchAll(/<textarea id="([\w-]+)"[^>]*>([^<]*)<\/textarea>/g)];
    for (const [, id, value] of shown) {
      const el = (elements[`#${id}`] ??= { id, value: "" });
      if (!el.typed) el.value = unescape(value);
      el.typed = false;
    }
    return html;
  }
  let ops = 0;
  const on = (type) => listeners.get(type) ?? [];
  const globals = {
    document: {
      hidden: false,
      addEventListener: (type, fn) => listeners.set(type, [...on(type), fn]),
      // Form controls by id, holding whatever the test put in them.
      querySelector: (selector) => elements[selector] ?? null,
    },
    fetch: async (url, o) => {
      calls.push({ url, o });
      const value = await handler(url, o);
      return value?.[HTTP] ?? { ok: true, status: o?.method === "POST" ? 201 : 200, json: async () => copy(value) };
    },
  };
  // After-hooks run first in, first out: the page is left before the globals go,
  // so a read still out lands on an inactive page.
  let page;
  t.after(() => page?.setActive(false));
  // The page's timers, on whatever setTimeout is installed when each is set (a
  // test's fakeClock, or the real one). Any still pending when the test ends is
  // dropped, so none outlives it.
  const pendingTimers = new Map();
  let timerKey = 0;
  const timers = {
    setTimeout(fn, ms) {
      const key = ++timerKey, clear = globalThis.clearTimeout;
      const id = globalThis.setTimeout(() => { pendingTimers.delete(key); fn(); }, ms);
      pendingTimers.set(key, () => clear(id));
      return key;
    },
    clearTimeout(key) { pendingTimers.get(key)?.(); pendingTimers.delete(key); },
  };
  t.after(() => { for (const clear of pendingTimers.values()) clear(); pendingTimers.clear(); });
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  // The sub-page last shown: the shell re-renders that one (#holdings/mine, or the paper account).
  let shown = null;
  page = createHoldingsPage({
    onChange: () => page.render(shown), toast: (text) => toasts.push(text), getToken: () => "tok",
    newOpId: () => `op-${++ops}`, timers, ...options,
  });
  const { render, setActive } = page;
  page.render = (sub) => follow(render(sub));
  page.setActive = (active, sub) => {
    if (active) shown = sub ?? null;
    setActive(active, sub);
  };
  return {
    page, calls, toasts, elements,
    get opIds() { return ops; },
    posts: () => calls.filter((c) => c.o?.method === "POST"),
    reads: () => calls.filter((c) => !c.o?.method),
    // A click on an element carrying data-holdings="<action>"; `detail` 2 is a double-click's second click.
    click(action, data = {}, detail = 1) {
      const el = { dataset: { holdings: action, ...data } };
      for (const fn of on("click")) fn({ detail, target: { closest: (selector) => (selector === "[data-holdings]" ? el : null) } });
    },
    // A click on something that is not one of the page's controls.
    clickElsewhere() {
      for (const fn of on("click")) fn({ detail: 1, target: { closest: () => null } });
    },
    // Typing into a form field: its value changes and an input event bubbles up.
    type(id, value) {
      const field = (elements[`#${id}`] ??= { id, value: "" });
      field.value = value;
      field.typed = true;
      for (const fn of on("input")) fn({ target: field });
    },
    // The browser tab is hidden or shown again.
    visibility(hidden) {
      globals.document.hidden = hidden;
      for (const fn of on("visibilitychange")) fn({});
    },
  };
}

// ---- the brief's six ----

test("tiles, rows and the T+1 reminder", async (t) => {
  const f = fixture(t, () => VIEW);
  f.page.setActive(true, "mine"); await settle();
  const html = f.page.render("mine");
  assert.match(html, /仓位[\s\S]*38%[\s\S]*现金 98,816/);
  assert.match(html, /今天[\s\S]*−344[\s\S]*浮动盈亏[\s\S]*\+492[\s\S]*持有[\s\S]*3 只/);
  assert.match(html, /sh600261[\s\S]*2000 股[\s\S]*成本 11\.98[\s\S]*今天买入[\s\S]*今天买的，明天才能卖/);
  assert.match(html, /sz002242[\s\S]*持有 6 天[\s\S]*没有提醒/);
  assert.match(html, /工作台不下单，只记你告诉它的成交。/);
});

test("submitting posts one guarded request even when clicked twice", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? { record: { id: "r9" }, duplicate: false, warnings: [] } : VIEW), { fields: { "trade-symbol": "002242", "trade-qty": "100", "trade-price": "37.2", "trade-date": "2026-12-04" } });
  f.page.setActive(true, "mine"); await settle();
  f.click("submit"); f.click("submit"); await settle();
  const posts = f.calls.filter((c) => c.o?.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/api/holdings/trades");
  assert.equal(posts[0].o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(posts[0].o.body), { opId: "op-1", side: "buy", symbol: "002242", qty: 100, price: 37.2, tradeDate: "2026-12-04" });
});

test("a network failure keeps the same opId for the retry", async (t) => {
  let down = true;
  const f = fixture(t, (url, o) => { if (o?.method === "POST" && down) throw new TypeError("fetch failed"); return o?.method === "POST" ? { record: {}, duplicate: false, warnings: [] } : VIEW; }, { fields: FIELDS });
  f.page.setActive(true, "mine"); await settle();
  f.click("submit"); await settle();
  assert.match(f.page.render("mine"), /没记上，网络不通。/);
  down = false; f.click("submit"); await settle();
  const ids = f.calls.filter((c) => c.o?.method === "POST").map((c) => JSON.parse(c.o.body).opId);
  assert.deepEqual(ids, ["op-1", "op-1"]);
});

test("a refusal shows the server's reason", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? httpError(422, { error: { code: "INSUFFICIENT_SELLABLE", message: "可卖数量不够：今天买的明天才能卖。" } }) : VIEW), { fields: FIELDS });
  f.page.setActive(true, "mine"); await settle();
  f.click("submit"); await settle();
  assert.match(f.page.render("mine"), /可卖数量不够：今天买的明天才能卖。/);
});

test("quotes down: quantities stay, results are dashes with a plain reason", async (t) => {
  const f = fixture(t, () => ({ ...VIEW, quoteState: "unavailable", marketValue: null, positionRatio: null, todayPnl: null, floatingPnl: null, incomplete: 3, positions: VIEW.positions.map((p) => ({ ...p, last: null, changePercent: null, floatingPct: null })) }));
  f.page.setActive(true, "mine"); await settle();
  assert.match(f.page.render("mine"), /行情暂时拿不到，盈亏先不算。[\s\S]*2000 股[\s\S]*成本 11\.98/);
});

test("nothing recorded yet: the opening form, not an empty table", async (t) => {
  const f = fixture(t, () => ({ empty: true, hasOpening: false, positions: [], records: [], cash: 0, quoteState: "fresh" }));
  f.page.setActive(true, "mine"); await settle();
  assert.match(f.page.render("mine"), /还没有记录。先记期初的现金和已有持仓，或者直接记第一笔成交。[\s\S]*opening-cash/);
});

// ---- the brief's behaviours the six do not pin ----

test("a recorded trade clears the form, reads the holdings again and toasts 记下了 then the warnings; the next one gets a new opId", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? { ...RECORDED, warnings: ["买入数量不是 100 的整数倍"] } : VIEW));
  f.page.setActive(true, "mine"); await settle();
  assert.equal(f.opIds, 0);
  f.type("trade-symbol", "002242");
  assert.equal(f.opIds, 1, "the opId is taken when the owner starts filling the trade in");
  f.type("trade-qty", "150"); f.type("trade-price", "37.2");
  assert.equal(f.opIds, 1);
  f.click("side", { side: "sell" });
  // What was typed survives a re-render: the markup carries it.
  let html = f.page.render("mine");
  assert.match(html, /data-holdings="side" data-side="sell" aria-pressed="true">卖出/);
  assert.match(html, /id="trade-symbol"[^>]* value="002242"[\s\S]*id="trade-qty"[^>]* value="150"[\s\S]*id="trade-price"[^>]* value="37\.2"/);
  f.click("submit"); await settle();
  assert.deepEqual(JSON.parse(f.posts()[0].o.body), { opId: "op-1", side: "sell", symbol: "002242", qty: 150, price: 37.2, tradeDate: "2026-12-04" });
  assert.deepEqual(f.toasts, ["记下了。", "买入数量不是 100 的整数倍。"]);
  assert.equal(f.reads().length, 2);
  html = f.page.render("mine");
  // The read after it came back; the line about it stays (until typing or 60 s).
  assert.match(html, /<p class="wb-cap">刚记下：卖出 002242 150 股，37\.20<\/p>/);
  assert.match(html, /id="trade-symbol"[^>]* value=""[\s\S]*id="trade-qty"[^>]* value=""[\s\S]*id="trade-price"[^>]* value=""[\s\S]*id="trade-date"[^>]* value="2026-12-04"/);
  assert.match(html, /data-side="buy" aria-pressed="true"/);
  f.type("trade-symbol", "600261"); f.type("trade-qty", "100"); f.type("trade-price", "12"); f.type("trade-date", "2026-12-04");
  f.click("submit"); await settle();
  assert.equal(JSON.parse(f.posts()[1].o.body).opId, "op-2");
});

test("any answer ends an opId: after a refusal the next click carries a new one; a 409 says why too", async (t) => {
  let answer = httpError(422, ERROR_SELLABLE);
  const f = fixture(t, (url, o) => (o?.method === "POST" ? answer : VIEW), { fields: FIELDS });
  f.page.setActive(true, "mine"); await settle();
  f.click("submit"); await settle();
  // The form keeps what was typed so it can be fixed.
  assert.match(f.page.render("mine"), /id="trade-symbol"[^>]* value="002242"/);
  assert.match(f.page.render("mine"), /可卖数量不够/);
  const conflict = "这个操作标识已经记过一笔内容不同的记录。刷新页面后重新填这一笔。";
  let release;
  answer = new Promise((resolve) => { release = () => resolve(httpError(409, { error: { code: "OPERATION_CONFLICT", message: conflict } })); });
  f.click("submit"); await settle();
  // While the next attempt is out, the last one's reason is gone.
  assert.doesNotMatch(f.page.render("mine"), /可卖数量不够/);
  release(); await settle();
  assert.deepEqual(f.posts().map((c) => JSON.parse(c.o.body).opId), ["op-1", "op-2"]);
  const html = f.page.render("mine");
  assert.match(html, new RegExp(conflict));
  assert.doesNotMatch(html, /可卖数量不够/);
  // Every answer is followed by a fresh read: a 409 means an earlier attempt did land.
  assert.equal(f.reads().length, 3);
  // A refusal without a reason still says something.
  answer = httpError(503, null);
  f.click("submit"); await settle();
  assert.match(f.page.render("mine"), /没记上，稍后再试。/);
});

test("a void that got no answer keeps its opId for the retry; another record gets its own", async (t) => {
  let down = true;
  const f = fixture(t, (url, o) => { if (o?.method === "POST" && down) throw new TypeError("fetch failed"); return o?.method === "POST" ? RECORDED : VIEW; });
  f.page.setActive(true, "mine"); await settle();
  f.click("void", { id: uuid(104) }); f.click("void", { id: uuid(104) }); await settle();
  assert.match(f.page.render("mine"), /没撤销上，网络不通。再撤销一次会接着撤销这一笔，不会重复。/);
  // No answer also ends the confirmation: it takes two clicks again.
  assert.doesNotMatch(f.page.render("mine"), /确定撤销/);
  down = false;
  f.click("void", { id: uuid(104) }); f.click("void", { id: uuid(104) }); await settle();
  f.click("void", { id: uuid(103) }); f.click("void", { id: uuid(103) }); await settle();
  assert.deepEqual(f.posts().map((c) => [c.url, JSON.parse(c.o.body).opId]), [
    [`/api/holdings/records/${uuid(104)}/void`, "op-1"],
    [`/api/holdings/records/${uuid(104)}/void`, "op-1"],
    [`/api/holdings/records/${uuid(103)}/void`, "op-2"],
  ]);
  assert.doesNotMatch(f.page.render("mine"), /没撤销上/);
});

// ---- controller ruling: what was just recorded is said without waiting for the read ----

const READ_DOWN = httpError(503, { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } });
const feed = (html) => /<ol class="wb-feed">[\s\S]*<\/ol>/.exec(html)[0];

test("a recorded trade is said at once: 记下了, then the warnings, and a line under 记下 that outlives a failed read", async (t) => {
  let down = false;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? { ...RECORDED, warnings: ["买入数量不是 100 的整数倍"] } : down ? READ_DOWN : VIEW));
  f.page.setActive(true, "mine"); await settle();
  const before = feed(f.page.render("mine"));
  f.type("trade-symbol", "002242"); f.type("trade-qty", "150"); f.type("trade-price", "37.2");
  f.click("side", { side: "sell" });
  down = true;
  f.click("submit"); await settle();
  assert.equal(f.reads().length, 2, "the read after the answer was made, and failed");
  assert.deepEqual(f.toasts, ["记下了。", "买入数量不是 100 的整数倍。"]);
  let html = f.page.render("mine");
  assert.match(html, /data-holdings="submit">记下<\/button><\/div><p class="wb-cap">刚记下：卖出 002242 150 股，37\.20（列表暂时没刷新，不用再记一次。）<\/p>/);
  assert.match(html, /id="trade-symbol"[^>]* value=""[\s\S]*id="trade-qty"[^>]* value=""[\s\S]*id="trade-price"[^>]* value=""/);
  assert.equal(feed(html), before, "the list is still the last one read");
  assert.match(html, /持仓这次没读出来，下面是上一次的。/);
  // Another failed read keeps the note; the next good one takes the note away and keeps the line.
  f.click("refresh"); await settle();
  assert.match(f.page.render("mine"), /刚记下：卖出 002242 150 股，37\.20（列表暂时没刷新，不用再记一次。）/);
  down = false;
  f.click("refresh"); await settle();
  html = f.page.render("mine");
  assert.match(html, /<p class="wb-cap">刚记下：卖出 002242 150 股，37\.20<\/p>/);
  assert.doesNotMatch(html, /不用再记一次|上一次的/);
});

test("the line shows as soon as the answer comes, before the read after it lands, stays after it, and goes with typing", async (t) => {
  const pending = [];
  let hold = false;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : hold ? new Promise((resolve) => pending.push(resolve)) : VIEW), { fields: FIELDS });
  f.page.setActive(true, "mine"); await settle();
  hold = true;
  f.click("submit"); await settle();
  assert.equal(pending.length, 1, "the read after the answer is still out");
  assert.match(f.page.render("mine"), /<p class="wb-cap">刚记下：买入 002242 100 股，37\.20<\/p>/);
  pending[0](copy(VIEW)); await settle();
  assert.match(f.page.render("mine"), /<p class="wb-cap">刚记下：买入 002242 100 股，37\.20<\/p>/, "a good read no longer retires it");
  // Starting a new entry retires it, before any read. (The form was cleared:
  // the next trade is typed in, and its symbol goes out without its edges.)
  f.type("trade-symbol", " 600261 "); f.type("trade-qty", "200"); f.type("trade-price", "12");
  f.click("submit"); await settle();
  assert.equal(JSON.parse(f.posts()[1].o.body).symbol, "600261");
  assert.match(f.page.render("mine"), /刚记下：买入 600261 200 股，12\.00<\/p>/);
  f.type("trade-qty", "2");
  assert.doesNotMatch(f.page.render("mine"), /刚记下/);
  pending[1](copy(VIEW)); await settle();
});

test("a write the server already had says so instead, with no 记下了 toast", async (t) => {
  let down = false;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? { record: { id: uuid(104) }, duplicate: true, warnings: ["买入数量不是 100 的整数倍"] } : down ? READ_DOWN : VIEW), { fields: FIELDS });
  f.page.setActive(true, "mine"); await settle();
  down = true;
  f.click("submit"); await settle();
  assert.deepEqual(f.toasts, ["买入数量不是 100 的整数倍。"]);
  const html = f.page.render("mine");
  assert.match(html, /data-holdings="submit">记下<\/button><\/div><p class="wb-cap">这一笔之前已经记过了，没有重复记。（列表暂时没刷新，不用再记一次。）<\/p>/);
  assert.doesNotMatch(html, /刚记下/);
  // A void the server already had: the same line, no 撤销了 toast.
  f.click("void", { id: uuid(104) }); f.click("void", { id: uuid(104) }); await settle();
  assert.deepEqual(f.toasts, ["买入数量不是 100 的整数倍。", "买入数量不是 100 的整数倍。"]);
  assert.match(f.page.render("mine"), /<h2>最近的记录<\/h2><p class="wb-cap">这一笔之前已经记过了，没有重复记。/);
});

test("an opening and a void are confirmed the same way, each line beside its own control", async (t) => {
  let down = false;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : down ? READ_DOWN : EMPTY), { fields: { "opening-cash": "160000" } });
  f.page.setActive(true, "mine"); await settle();
  down = true;
  f.click("opening-submit"); await settle();
  assert.deepEqual(f.toasts, ["记下了。"]);
  let html = f.page.render("mine");
  assert.match(html, /data-holdings="opening-submit">记下<\/button><\/div><p class="wb-cap">刚记下：期初（列表暂时没刷新，不用再记一次。）<\/p>/);
  assert.match(html, /id="opening-cash"[^>]* value=""/);
  // Typing in the opening form is a new entry as well.
  f.type("opening-cash", "1");
  assert.doesNotMatch(f.page.render("mine"), /刚记下/);
  const g = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : down ? READ_DOWN : VIEW));
  down = false;
  g.page.setActive(true, "mine"); await settle();
  down = true;
  g.click("void", { id: uuid(104) }); g.click("void", { id: uuid(104) }); await settle();
  assert.deepEqual(g.toasts, ["撤销了。"]);
  html = g.page.render("mine");
  assert.match(html, /<h2>最近的记录<\/h2><p class="wb-cap">刚撤销了一笔（列表暂时没刷新，不用再记一次。）<\/p><ol class="wb-feed">/);
  down = false;
  g.click("refresh"); await settle();
  assert.match(g.page.render("mine"), /<h2>最近的记录<\/h2><p class="wb-cap">刚撤销了一笔<\/p><ol class="wb-feed">/);
});

// A hand clock passed to the page as its timers (setImmediate stays real, so settle() works).
function manualTimers() {
  let now = 0, nextId = 1;
  const timers = new Map();
  return {
    setTimeout: (fn, ms = 0) => { timers.set(nextId, { at: now + ms, fn }); return nextId++; },
    clearTimeout: (id) => { timers.delete(id); },
    tick(ms) {
      now += ms;
      const due = [...timers].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) if (timers.delete(id)) timer.fn();
    },
  };
}

test("final fix S14: the line stays through good reads and goes after 60 s or with typing, whichever comes first", async (t) => {
  const clock = manualTimers();
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : VIEW), { fields: FIELDS, timers: clock });
  const line = /<p class="wb-cap">刚记下：买入 002242 100 股，37\.20<\/p>/;
  f.page.setActive(true, "mine"); await settle();
  f.click("submit"); await settle();
  assert.match(f.page.render("mine"), line);
  // The 30 s poll reads the holdings again; the line stays.
  clock.tick(30000); await settle();
  assert.equal(f.reads().length, 3);
  assert.match(f.page.render("mine"), line);
  clock.tick(29999); await settle();
  assert.match(f.page.render("mine"), line);
  clock.tick(1); await settle();
  assert.doesNotMatch(f.page.render("mine"), /刚记下/);
  // A newer entry has its own 60 s: the older one's time running out does not take its line.
  f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
  f.click("submit"); await settle();
  clock.tick(40000); await settle();
  f.click("void", { id: uuid(104) }); f.click("void", { id: uuid(104) }); await settle();
  assert.match(f.page.render("mine"), /<p class="wb-cap">刚撤销了一笔<\/p>/);
  clock.tick(20000); await settle();
  assert.match(f.page.render("mine"), /<p class="wb-cap">刚撤销了一笔<\/p>/, "60 s after the trade, 20 s after the void");
  clock.tick(40000); await settle();
  assert.doesNotMatch(f.page.render("mine"), /刚撤销/);
  // Typing before the 60 s retires it at once.
  f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
  f.click("submit"); await settle();
  assert.match(f.page.render("mine"), line);
  f.type("trade-qty", "2");
  assert.doesNotMatch(f.page.render("mine"), /刚记下/);
});

// ---- review fix round 1 ----

test("fix 1: a double-click on 记下 records once, even when the 201 lands between its two clicks", async (t) => {
  const cases = [
    ["trade", "submit", VIEW, FIELDS, /<p class="wb-cap">刚记下：买入 002242 100 股，37\.20<\/p>/],
    ["opening", "opening-submit", EMPTY, { "opening-cash": "160000" }, /<p class="wb-cap">刚记下：期初<\/p>/],
  ];
  // The shell re-renders at once (the form is then empty), or has not re-rendered yet (the form still shows the entry).
  for (const [kind, action, view, fields, line] of cases) for (const rerenders of [true, false]) {
    const label = `${kind}, ${rerenders ? "re-rendered" : "not re-rendered"}`;
    const pending = [];
    let hold = false;
    const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : hold ? new Promise((resolve) => pending.push(resolve)) : view),
      { fields, ...(rerenders ? {} : { onChange() {} }) });
    f.page.setActive(true, "mine"); await settle();
    hold = true;
    f.click(action, {}, 1); await settle();
    assert.equal(f.posts().length, 1, label);
    assert.equal(pending.length, 1, `${label}: the 201 is in, the read after it is still out`);
    f.click(action, {}, 2); await settle();
    assert.equal(f.posts().length, 1, label);
    const html = f.page.render("mine");
    assert.match(html, line, label);
    assert.doesNotMatch(html, /role="alert"/, label);
    pending[0](copy(view)); await settle();
  }
});

test("fix 1: an entry the page can see is empty is refused with no request, and the line about the last one stays", async (t) => {
  const pending = [];
  let hold = false;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : hold ? new Promise((resolve) => pending.push(resolve)) : VIEW));
  f.page.setActive(true, "mine"); await settle();
  for (const [symbol, qty, price] of [["", "", ""], ["  ", "100", "37.2"], ["002242", "", "37.2"], ["002242", "100", " "]]) {
    f.type("trade-symbol", symbol); f.type("trade-qty", qty); f.type("trade-price", price);
    f.click("submit"); await settle();
    assert.match(f.page.render("mine"), /data-holdings="submit">记下<\/button><\/div><p class="wb-warn" role="alert"><span>先把证券、数量和成交价填上。<\/span><\/p>/, JSON.stringify([symbol, qty, price]));
  }
  assert.equal(f.posts().length, 0);
  // One recorded, then a separate click on the form the success emptied.
  f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
  hold = true;
  f.click("submit"); await settle();
  f.click("submit"); await settle();
  assert.equal(f.posts().length, 1);
  assert.match(f.page.render("mine"), /<p class="wb-cap">刚记下：买入 002242 100 股，37\.20<\/p><p class="wb-warn" role="alert"><span>先把证券、数量和成交价填上。<\/span><\/p>/);
  pending[0](copy(VIEW)); await settle();
  // An opening with no cash.
  const g = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : EMPTY));
  g.page.setActive(true, "mine"); await settle();
  for (const cash of ["", "   "]) {
    g.type("opening-cash", cash);
    g.click("opening-submit"); await settle();
    assert.match(g.page.render("mine"), /data-holdings="opening-submit">记下<\/button><\/div><p class="wb-warn" role="alert"><span>先填期初的现金。<\/span><\/p>/);
  }
  assert.equal(g.posts().length, 0);
});

test("fix 1: a shell render that throws as a write starts does not leave 记下 stuck", async (t) => {
  let boom = false;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : VIEW), { fields: FIELDS, onChange() { if (boom) { boom = false; throw new Error("render failed"); } } });
  f.page.setActive(true, "mine"); await settle();
  boom = true;
  f.click("submit"); await settle();
  assert.equal(f.posts().length, 0, "the render failed before the request went out");
  f.click("submit"); await settle();
  assert.deepEqual(f.posts().map((c) => JSON.parse(c.o.body).opId), ["op-1"]);
});

// ---- the addendum's rulings ----

test("ruling 1: the day tile is labelled with the quote day when that is not today; a blank result keeps its label", async (t) => {
  const view = { ...copy(VIEW), today: "2026-12-05", resultDate: "2026-12-04" };
  const f = fixture(t, () => view);
  f.page.setActive(true, "mine"); await settle();
  let html = f.page.render("mine");
  assert.match(html, /<div><span>12-04<\/span><b class="down">−344<\/b><span class="n down">−0\.2%<\/span><\/div>/);
  assert.doesNotMatch(html, /<span>今天<\/span>/);
  Object.assign(view, { todayPnl: null, todayPnlPct: null });
  f.click("refresh"); await settle();
  assert.match(f.page.render("mine"), /<div><span>12-04<\/span><b>—<\/b><\/div>/);
  Object.assign(view, { resultDate: null });
  f.click("refresh"); await settle();
  html = f.page.render("mine");
  assert.match(html, /<div><span>今天<\/span><b>—<\/b><\/div>/);
  // The other tiles are unaffected.
  assert.match(html, /<div><span>浮动盈亏<\/span><b class="up">\+492<\/b><span class="n up">\+0\.8%<\/span><\/div>/);
});

test("ruling 2: a ledger that does not add up says why, blanks the figures, and keeps 撤销 and 记一笔", async (t) => {
  const message = "成交记录对不上：2026-12-03 卖出 sz002242 900 股那一笔只有 500 股可卖。补记它之前的买入，或者撤销这笔卖出。";
  // As the holdings service builds it for that ledger.
  const broken = {
    ...copy(VIEW), resultDate: null, ledgerError: { code: "INSUFFICIENT_SELLABLE", message }, cash: null, quoteState: "unavailable",
    marketValue: null, positionRatio: null, todayPnl: null, todayPnlPct: null, floatingPnl: null, floatingPct: null, incomplete: 0, positions: [],
    records: [trade(200, "sell", "sz002242", 900, 36, "2026-12-03", { recordedAt: "2026-12-04T02:43:00.000Z" }), ...copy(VIEW.records)],
  };
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : broken));
  f.page.setActive(true, "mine"); await settle();
  let html = f.page.render("mine");
  // The reason once, at the top; its lead-in is not doubled.
  assert.ok(html.startsWith(`<p class="wb-warn"><span>${message}</span></p><div class="wb-tiles">`));
  assert.equal(html.split("成交记录对不上：").length, 2);
  assert.match(html, /<div><span>仓位<\/span><b>—<\/b><\/div><div><span>今天<\/span><b>—<\/b><\/div><div><span>浮动盈亏<\/span><b>—<\/b><\/div><div><span>持有<\/span><b>—<\/b><\/div>/);
  assert.doesNotMatch(html, /hd-head|hd-row|行情暂时拿不到|现金 /);
  assert.match(html, /<h1>手里的票<\/h1><p class="wb-empty">成交记录对上之前，这里先不列持仓。<\/p>/);
  assert.match(html, /id="trade-symbol"[\s\S]*data-holdings="submit"/);
  assert.match(html, new RegExp(`最近的记录[\\s\\S]*卖出 sz002242。[\\s\\S]*data-holdings="void" data-id="${uuid(200)}">撤销<`));
  // Voiding the offending record is how the owner recovers.
  f.click("void", { id: uuid(200) }); f.click("void", { id: uuid(200) }); await settle();
  assert.equal(f.posts()[0].url, `/api/holdings/records/${uuid(200)}/void`);
  // A reason without the lead-in gets it.
  broken.ledgerError = { code: "INVALID_TRADE", message: "已记的第 3 条记录有问题：记录时间的格式不对。" };
  f.click("refresh"); await settle();
  html = f.page.render("mine");
  assert.match(html, /<p class="wb-warn"><span>成交记录对不上：已记的第 3 条记录有问题：记录时间的格式不对。<\/span><\/p>/);
});

test("ruling 3: the date box starts at the view's today and its value is what is sent; a blank date is not sent", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : VIEW));
  f.page.setActive(true, "mine"); await settle();
  assert.match(f.page.render("mine"), /<label for="trade-date">成交日期<input id="trade-date" class="wb-in" type="date" value="2026-12-04"><\/label>/);
  // Untouched: today goes out explicitly.
  f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
  f.click("submit"); await settle();
  assert.equal(JSON.parse(f.posts()[0].o.body).tradeDate, "2026-12-04");
  // A past date, as typed (the form was cleared by the success).
  f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
  f.type("trade-date", "2026-12-03");
  f.click("submit"); await settle();
  assert.equal(JSON.parse(f.posts()[1].o.body).tradeDate, "2026-12-03");
  // A cleared date box is said in the form; the server is not left to pick the day.
  f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
  f.type("trade-date", "");
  f.click("submit"); await settle();
  assert.equal(f.posts().length, 2);
  assert.match(f.page.render("mine"), /data-holdings="submit">记下<\/button><\/div><p class="wb-warn" role="alert"><span>成交日期要填。<\/span><\/p>/);
});

test("final fix S3: the date box starts at the quote day, so on a Saturday it is Friday; without one, today", async (t) => {
  const saturday = { ...copy(VIEW), today: "2026-12-05", resultDate: "2026-12-04" };
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : saturday));
  f.page.setActive(true, "mine"); await settle();
  assert.match(f.page.render("mine"), /<input id="trade-date" class="wb-in" type="date" value="2026-12-04">/);
  f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
  f.click("submit"); await settle();
  assert.equal(JSON.parse(f.posts()[0].o.body).tradeDate, "2026-12-04");
  // No known quote day (the calendar has run out): today.
  const unknown = { ...copy(VIEW), today: "2027-01-04", resultDate: null };
  const g = fixture(t, () => unknown);
  g.page.setActive(true, "mine"); await settle();
  assert.match(g.page.render("mine"), /<input id="trade-date" class="wb-in" type="date" value="2027-01-04">/);
});

test("final fix S2: an optional 费用 box; a fee goes out only when filled, and one that is not a number is refused here", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : VIEW));
  f.page.setActive(true, "mine"); await settle();
  assert.match(f.page.render("mine"), /<label for="trade-price">[\s\S]*<label for="trade-fee">费用（可以不填）<input id="trade-fee" class="wb-in" inputmode="decimal"[^>]* value=""><\/label>[\s\S]*<label for="trade-date">/);
  const fill = (fee) => {
    f.type("trade-symbol", "002242"); f.type("trade-qty", "100"); f.type("trade-price", "37.2");
    if (fee !== undefined) f.type("trade-fee", fee);
  };
  for (const bad of ["abc", "-1", "5元", "1,000"]) {
    fill(bad);
    f.click("submit"); await settle();
    assert.match(f.page.render("mine"), /data-holdings="submit">记下<\/button><\/div><p class="wb-warn" role="alert"><span>费用要是数字。<\/span><\/p>/, bad);
  }
  assert.equal(f.posts().length, 0);
  fill(" 5.2 ");
  f.click("submit"); await settle();
  assert.deepEqual(JSON.parse(f.posts()[0].o.body), { opId: "op-1", side: "buy", symbol: "002242", qty: 100, price: 37.2, fee: 5.2, tradeDate: "2026-12-04" });
  // The success empties the box; left blank, no fee goes out.
  assert.match(f.page.render("mine"), /id="trade-fee"[^>]* value=""/);
  fill();
  f.click("submit"); await settle();
  assert.ok(!("fee" in JSON.parse(f.posts()[1].o.body)));
  fill("   ");
  f.click("submit"); await settle();
  assert.ok(!("fee" in JSON.parse(f.posts()[2].o.body)), "a box of spaces is blank");
  fill("0");
  f.click("submit"); await settle();
  assert.equal(JSON.parse(f.posts()[3].o.body).fee, 0);
});

test("ruling 4: 记期初 takes the cash and one holding per line; a line it cannot read is said and nothing is sent", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : EMPTY));
  f.page.setActive(true, "mine"); await settle();
  const html = f.page.render("mine");
  assert.match(html, /<h2>记期初<\/h2><div class="wb-form"><label for="opening-cash">[^<]+<input id="opening-cash" class="wb-in"[^>]* required/);
  assert.match(html, /<label for="opening-positions">[^<]+<textarea id="opening-positions" class="wb-in"/);
  assert.match(html, /data-holdings="opening-submit">记下<\/button>/);
  // The cash is required (blank is item 2 of fix round 1); filled in, it must be a number of at least 0.
  for (const cash of ["-1", "abc", "1,000"]) {
    f.type("opening-cash", cash);
    f.click("opening-submit"); await settle();
    assert.match(f.page.render("mine"), /期初现金要填一个不小于 0 的数。/, cash);
  }
  f.type("opening-cash", "160000");
  for (const bad of ["002242 500", "002242 500 37.20 x", "002242 0 37.2", "002242 500 -1", "002242 abc 37.2", "002242,500,37.2", "002242 500 0"]) {
    f.type("opening-positions", `600261 2000 11.98\n${bad}\n`);
    f.click("opening-submit"); await settle();
    assert.ok(f.page.render("mine").includes(`这一行看不懂：${bad}`), bad);
  }
  assert.equal(f.posts().length, 0);
  // Blank lines and the edges of a line do not count; codes go as typed.
  f.type("opening-positions", "  002242 500 37.20 \r\n\n\tsh600261\t2000  11.98\n");
  f.click("opening-submit"); await settle();
  const [post] = f.posts();
  assert.equal(post.url, "/api/holdings/opening");
  assert.deepEqual(JSON.parse(post.o.body), { opId: "op-1", cash: 160000, positions: [{ symbol: "002242", qty: 500, cost: 37.2 }, { symbol: "sh600261", qty: 2000, cost: 11.98 }] });
  assert.doesNotMatch(f.page.render("mine"), /这一行看不懂/);
  // Cash alone is an opening too.
  const g = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : EMPTY), { fields: { "opening-cash": "0" } });
  g.page.setActive(true, "mine"); await settle();
  g.click("opening-submit"); await settle();
  assert.deepEqual(JSON.parse(g.posts()[0].o.body), { opId: "op-1", cash: 0, positions: [] });
  // Once anything is recorded the form is gone, and its button does nothing.
  const h = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : VIEW), { fields: { "opening-cash": "1" } });
  h.page.setActive(true, "mine"); await settle();
  assert.doesNotMatch(h.page.render("mine"), /记期初|opening-cash/);
  h.click("opening-submit"); await settle();
  assert.equal(h.posts().length, 0);
});

test("ruling 5: 撤销 asks for a second click; a double-click or a click elsewhere does not send", async (t) => {
  const view = copy(VIEW);
  view.records[1].voided = true;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : view));
  f.page.setActive(true, "mine"); await settle();
  const [a, b] = [uuid(104), uuid(102)];
  const armed = (id) => new RegExp(`data-id="${id}">确定撤销？再点一次<`);
  let html = f.page.render("mine");
  // A voided record is struck through, says so, and has no 撤销.
  assert.match(html, /<s><b>买入 sz002696。<\/b><span class="n">1200<\/span> 股，<span class="n">15\.52<\/span>。<\/s><\/div><span>已撤销<\/span><\/li>/);
  assert.doesNotMatch(html, new RegExp(`data-id="${uuid(103)}"`));
  assert.match(html, new RegExp(`data-holdings="void" data-id="${a}">撤销<`));
  f.click("void", { id: a });
  assert.match(f.page.render("mine"), armed(a));
  f.click("void", { id: a }, 2); // the second click of a double-click
  assert.match(f.page.render("mine"), armed(a));
  f.clickElsewhere();
  assert.doesNotMatch(f.page.render("mine"), /确定撤销/);
  // Another 撤销, and any other control, count as "elsewhere" too.
  f.click("void", { id: a }); f.click("void", { id: b });
  html = f.page.render("mine");
  assert.match(html, armed(b));
  assert.doesNotMatch(html, armed(a));
  f.click("refresh"); await settle();
  assert.doesNotMatch(f.page.render("mine"), /确定撤销/);
  assert.equal(f.posts().length, 0);
  f.click("void", { id: a }); f.click("void", { id: a }); await settle();
  const [post] = f.posts();
  assert.equal(post.url, `/api/holdings/records/${a}/void`);
  assert.equal(post.o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(post.o.body), { opId: "op-1" });
  assert.doesNotMatch(f.page.render("mine"), /确定撤销/);
  // A refused void says why, above the list.
  const g = fixture(t, (url, o) => (o?.method === "POST" ? httpError(422, { error: { code: "VOID_BREAKS_LATER", message: "撤销不了：撤销后，那笔卖出没有可卖的股数。" } }) : VIEW));
  g.page.setActive(true, "mine"); await settle();
  g.click("void", { id: b }); g.click("void", { id: b }); await settle();
  assert.match(g.page.render("mine"), /<h2>最近的记录<\/h2><p class="wb-warn" role="alert"><span>撤销不了：撤销后，那笔卖出没有可卖的股数。<\/span><\/p><ol class="wb-feed">/);
});

test("ruling 6: one write at a time across the page; the flag resets even when the request never went out", async (t) => {
  const pending = [];
  const later = (url, o) => (o?.method === "POST" ? new Promise((resolve) => pending.push(() => resolve(RECORDED))) : VIEW);
  const f = fixture(t, later, { fields: FIELDS });
  f.page.setActive(true, "mine"); await settle();
  f.click("submit"); await settle();
  let html = f.page.render("mine");
  assert.match(html, /data-holdings="submit" disabled>记下/);
  assert.match(html, new RegExp(`data-holdings="void" data-id="${uuid(104)}" disabled>撤销`));
  f.click("void", { id: uuid(104) }); f.click("void", { id: uuid(104) }); f.click("submit"); await settle();
  assert.equal(f.posts().length, 1);
  pending[0](); await settle();
  assert.doesNotMatch(f.page.render("mine"), /disabled/);
  f.click("void", { id: uuid(104) }); f.click("void", { id: uuid(104) }); await settle();
  assert.equal(f.posts().length, 2);
  pending[1](); await settle();
  // The opening is held to the same rule.
  const g = fixture(t, (url, o) => (o?.method === "POST" ? later(url, o) : EMPTY), { fields: { ...FIELDS, "opening-cash": "160000" } });
  g.page.setActive(true, "mine"); await settle();
  g.click("opening-submit"); g.click("submit"); g.click("opening-submit"); await settle();
  assert.deepEqual(g.posts().map((c) => c.url), ["/api/holdings/opening"]);
  assert.match(g.page.render("mine"), /data-holdings="opening-submit" disabled>记下[\s\S]*data-holdings="submit" disabled>记下/);
  pending[2](); await settle();
  // A token that cannot be read means nothing went out: the same opId waits, and the next click works.
  let broken = true;
  const h = fixture(t, later, { fields: FIELDS, getToken: () => { if (broken) throw new Error("no token yet"); return "tok"; } });
  h.page.setActive(true, "mine"); await settle();
  h.click("submit"); await settle();
  assert.equal(h.posts().length, 0);
  assert.match(h.page.render("mine"), /没记上，网络不通。再点一次&quot;记下&quot;会接着记这一笔，不会重复。/);
  broken = false;
  h.click("submit"); await settle();
  assert.deepEqual(h.posts().map((c) => JSON.parse(c.o.body).opId), ["op-1"]);
  pending[3](); await settle();
});

test("ruling 7: money whole with separators and signs, percentages to one decimal, prices to two, blanks as dashes", async (t) => {
  const view = copy(VIEW);
  Object.assign(view, { cash: -1234567.5, cashNegative: true, positionRatio: 1.2049, todayPnl: 12345.5, todayPnlPct: 0.01234, floatingPnl: -0.4, floatingPct: -0.00004 });
  view.positions[0] = { ...view.positions[0], qty: 12000, avgCost: 1234.5, last: 1234.567, changePercent: 0.04, floatingPct: null, holdDays: null };
  view.positions[1] = { ...view.positions[1], changePercent: -2.25, floatingPct: -0.0617 };
  const f = fixture(t, () => view);
  f.page.setActive(true, "mine"); await settle();
  const html = f.page.render("mine");
  assert.match(html, /<div><span>仓位<\/span><b>120%<\/b><span class="n">现金 −1,234,568<\/span><\/div>/);
  assert.match(html, /<div><span>今天<\/span><b class="up">\+12,346<\/b><span class="n up">\+1\.2%<\/span><\/div>/);
  assert.match(html, /<div><span>浮动盈亏<\/span><b>0<\/b><span class="n">0\.0%<\/span><\/div>/);
  assert.match(html, /<p class="wb-warn"><span>现金算出来是负的，检查一下期初现金。<\/span><\/p>/);
  assert.match(html, /<div>12000 股<small>成本 1,234\.50<\/small><\/div><div>1,234\.57<small>0\.0%<\/small><\/div><div>—<\/div>/);
  assert.match(html, /<div>1200 股<small>成本 15\.52<\/small><\/div><div>16\.48<small class="down">−2\.3%<\/small><\/div><div class="down">−6\.2%<small>持有 4 天<\/small><\/div>/);
});

test("ruling 8: what comes from the view or the owner is escaped; server messages are text", async (t) => {
  const evil = '<img src=x onerror=1>"';
  const view = copy(VIEW);
  view.positions[0] = { ...view.positions[0], name: evil, source: evil, reminders: [{ kind: "x", text: evil }] };
  view.records[0] = { ...view.records[0], name: evil, id: evil };
  view.ledgerError = null;
  const f = fixture(t, (url, o) => (o?.method === "POST" ? httpError(422, { error: { code: "INVALID_TRADE", message: evil } }) : view));
  f.page.setActive(true, "mine"); await settle();
  f.type("trade-symbol", evil); f.type("trade-qty", "1"); f.type("trade-price", "1");
  f.click("submit"); await settle();
  const html = f.page.render("mine");
  assert.doesNotMatch(html, /<img|onerror=1>"/);
  assert.match(html, /<strong>&lt;img src=x onerror=1&gt;&quot;<\/strong><small>&lt;img src=x onerror=1&gt;&quot;<\/small>/);
  assert.match(html, /<span>&lt;img src=x onerror=1&gt;&quot;<\/span><\/div><\/div>/);
  assert.match(html, /data-id="&lt;img src=x onerror=1&gt;&quot;"/);
  assert.match(html, /id="trade-symbol"[^>]* value="&lt;img src=x onerror=1&gt;&quot;"/);
  assert.match(html, /<p class="wb-warn" role="alert"><span>&lt;img src=x onerror=1&gt;&quot;<\/span><\/p>/);
  // The symbol went to the server exactly as typed.
  assert.equal(JSON.parse(f.posts()[0].o.body).symbol, evil);
  // A broken ledger's reason, and a line the opening cannot read.
  const g = fixture(t, () => ({ ...copy(EMPTY), ledgerError: { code: "X", message: evil } }));
  g.page.setActive(true, "mine"); await settle();
  assert.match(g.page.render("mine"), /<p class="wb-warn"><span>成交记录对不上：&lt;img src=x onerror=1&gt;&quot;<\/span><\/p>/);
  const h = fixture(t, () => EMPTY, { fields: { "opening-cash": "1", "opening-positions": evil } });
  h.page.setActive(true, "mine"); await settle();
  h.click("opening-submit"); await settle();
  const opening = h.page.render("mine");
  assert.doesNotMatch(opening, /<img/);
  assert.match(opening, /这一行看不懂：&lt;img src=x onerror=1&gt;&quot;/);
  assert.match(opening, /<textarea id="opening-positions"[^>]*>&lt;img src=x onerror=1&gt;&quot;<\/textarea>/);
});

// A hand clock for setTimeout / clearTimeout (setImmediate stays real, so settle() works).
// Installed after the fixture, so its after-hook runs once the page has been left.
function fakeClock(t) {
  let now = 0, nextId = 1;
  const timers = new Map();
  const fakes = {
    setTimeout: (fn, ms = 0) => { timers.set(nextId, { at: now + ms, fn }); return nextId++; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => Object.defineProperty(globalThis, name, original));
  }
  return {
    tick(ms) {
      now += ms;
      const due = [...timers].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) if (timers.delete(id)) timer.fn();
    },
  };
}

test("ruling 9: reads every 30 s while shown, never two at once, and stops when left or hidden", async (t) => {
  const pending = [];
  let hold = false;
  const f = fixture(t, () => (hold ? new Promise((resolve) => pending.push(resolve)) : copy(VIEW)));
  const clock = fakeClock(t);
  f.page.setActive(true, "mine"); await settle();
  assert.equal(f.reads().length, 1);
  assert.equal(f.reads()[0].url, "/api/holdings");
  clock.tick(29999); await settle();
  assert.equal(f.reads().length, 1);
  clock.tick(1); await settle();
  assert.equal(f.reads().length, 2);
  // Hidden: no reads. Shown again: one read at once, then every 30 s.
  f.visibility(true);
  clock.tick(120000); await settle();
  assert.equal(f.reads().length, 2);
  f.visibility(false); await settle();
  assert.equal(f.reads().length, 3);
  clock.tick(30000); await settle();
  assert.equal(f.reads().length, 4);
  // While a read is out, 刷新, showing the page again and the clock add none.
  hold = true;
  clock.tick(30000); await settle();
  assert.equal(f.reads().length, 5);
  f.click("refresh"); f.visibility(false); clock.tick(10000); await settle();
  assert.equal(f.reads().length, 5);
  // A read that lands while the page is hidden schedules nothing.
  f.visibility(true);
  pending[0](copy(VIEW)); await settle();
  clock.tick(120000); await settle();
  assert.equal(f.reads().length, 5);
  f.visibility(false); await settle();
  assert.equal(f.reads().length, 6);
  // Leaving aborts the read still out, and nothing more is read.
  const last = f.reads().at(-1);
  assert.equal(last.o.signal.aborted, false);
  f.page.setActive(false);
  assert.equal(last.o.signal.aborted, true);
  clock.tick(600000); f.visibility(false); f.click("refresh"); await settle();
  assert.equal(f.reads().length, 6);
});

test("ruling 9: a failed read keeps the last view and says so; with none, a plain line", async (t) => {
  let fail = true;
  const f = fixture(t, () => (fail ? httpError(503, { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } }) : VIEW));
  f.page.setActive(true, "mine"); await settle();
  let html = f.page.render("mine");
  assert.match(html, /<p class="wb-warn"><span>持仓暂时读不出来，稍后再试。<\/span><\/p>/);
  assert.doesNotMatch(html, /hd-row/);
  fail = false; f.click("refresh"); await settle();
  assert.doesNotMatch(f.page.render("mine"), /读不出来|上一次/);
  fail = true; f.click("refresh"); await settle();
  html = f.page.render("mine");
  assert.match(html, /持仓这次没读出来，下面是上一次的。[\s\S]*2000 股/);
  assert.match(html, /class="freshness">更新于 10:42:00<button type="button" data-holdings="refresh">刷新<\/button><\/p>/);
});

test("ruling 10: holdings go nowhere but this page's markup; every request is the holdings API's", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? RECORDED : VIEW), { fields: FIELDS });
  assert.deepEqual(Object.keys(f.page).sort(), ["render", "setActive"]);
  f.click("refresh"); f.click("submit"); await settle();
  assert.equal(f.calls.length, 0, "nothing is read or written while the page is not shown");
  f.page.setActive(true, "mine"); await settle();
  f.click("submit"); await settle();
  f.click("void", { id: uuid(104) }); f.click("void", { id: uuid(104) }); await settle();
  assert.ok(f.calls.length >= 4);
  assert.ok(f.calls.every((c) => c.url.startsWith("/api/holdings")));
  for (const read of f.reads()) assert.deepEqual(Object.keys(read.o).sort(), ["cache", "signal"]);
  // Toasts confirm; they carry no holdings.
  assert.deepEqual(f.toasts, ["记下了。", "撤销了。"]);
});

test("final fix M3: past the trading calendar one line says the price dates cannot be checked, and the priced holdings count", async (t) => {
  const CALENDAR = "交易日历只核实到 2026-12-31，价格日期没法核对。";
  // The view holdings-service gives at 2027-01-04 with good quotes dated that day.
  const view = { ...copy(VIEW), today: "2027-01-04", resultDate: null, calendarMissing: true, todayPnl: null, todayPnlPct: null };
  const f = fixture(t, () => view);
  f.page.setActive(true, "mine"); await settle();
  let html = f.page.render("mine");
  assert.match(html, /^<p class="wb-warn"><span>交易日历只核实到 2026-12-31，价格日期没法核对。<\/span><\/p><div class="wb-tiles">/);
  assert.equal(html.split(CALENDAR).length, 2, "said once");
  assert.doesNotMatch(html, /没有报价/);
  assert.match(html, /今天[\s\S]*?<b>—<\/b>[\s\S]*浮动盈亏[\s\S]*\+492/);
  // A quote too old to use is still counted as missing, beside the calendar line.
  view.incomplete = 1;
  f.click("refresh"); await settle();
  html = f.page.render("mine");
  assert.match(html, /有 1 只没有报价，合计不含它们。[\s\S]*交易日历只核实到 2026-12-31/);
  // Inside the calendar: no such line.
  view.calendarMissing = false;
  f.click("refresh"); await settle();
  assert.doesNotMatch(f.page.render("mine"), /交易日历/);
});

test("status lines: missing quotes, negative cash and unreadable lines each say so", async (t) => {
  const view = { ...copy(VIEW), incomplete: 1, cashNegative: true, damagedLines: 2 };
  view.positions[0] = { ...view.positions[0], last: null, changePercent: null, floatingPct: null };
  const f = fixture(t, () => view);
  f.page.setActive(true, "mine"); await settle();
  const html = f.page.render("mine");
  assert.match(html, /^<p class="wb-warn"><span>有 1 只没有报价，合计不含它们。<\/span><\/p><p class="wb-warn"><span>现金算出来是负的，检查一下期初现金。<\/span><\/p><p class="wb-warn"><span>成交记录文件里有 2 行读不出来，没有计入。<\/span><\/p><div class="wb-tiles">/);
  assert.match(html, /<div>500 股<small>成本 37\.20<\/small><\/div><div>—<small>—<\/small><\/div><div>—<small>持有 6 天<\/small><\/div>/);
  assert.match(html, /提醒只来自三处：打法写明的卖出规则、交易所的规则、消息页标了&quot;注意&quot;的公告。/);
});

// ---- browser walk-through after the final fix wave ----

test("walk-through: the opening's 刚记下 line survives the opening form going away", async (t) => {
  let opened = false;
  const f = fixture(t, (url, o) => { if (o?.method === "POST") { opened = true; return RECORDED; } return opened ? VIEW : EMPTY; }, { fields: { "opening-cash": "160000" } });
  f.page.setActive(true, "mine"); await settle();
  f.click("opening-submit"); await settle();
  const html = f.page.render("mine");
  assert.doesNotMatch(html, /opening-submit/);
  assert.match(html, /<h1>手里的票<\/h1><p class="wb-cap">刚记下：期初<\/p>/);
});

test("walk-through: the date box takes the server's default trade date first", async (t) => {
  // Nothing recorded on a Sunday: no quote day is known, the server names Friday.
  const sunday = { ...copy(EMPTY), today: "2026-12-06", resultDate: "2026-12-06", defaultTradeDate: "2026-12-04" };
  const f = fixture(t, () => sunday);
  f.page.setActive(true, "mine"); await settle();
  assert.match(f.page.render("mine"), /<input id="trade-date" class="wb-in" type="date" value="2026-12-04">/);
});

test("walk-through: an opening with holdings is dated by the day they stand as of", async (t) => {
  const view = { ...copy(VIEW), today: "2026-12-06" };
  view.records.at(-1).asOf = "2026-12-05";
  const f = fixture(t, () => view);
  f.page.setActive(true, "mine"); await settle();
  assert.match(f.page.render("mine"), /<time class="n" datetime="2026-12-05">12-05<\/time><div><b>期初。<\/b>截至这天收盘的现金和持仓。<\/div>/);
  // Cash only: dated by the day it was recorded.
  const cashOnly = { ...copy(VIEW), today: "2026-12-06" };
  const g = fixture(t, () => cashOnly);
  g.page.setActive(true, "mine"); await settle();
  assert.match(g.page.render("mine"), /<time class="n" datetime="2026-12-04">12-04<\/time><div><b>期初。<\/b>现金。<\/div>/);
});

// ---- the paper account (stage 1, Task 17): the default sub-page of 持仓 ----

// A PaperView as GET /api/paper answers it (paper-view.mjs, plus the watch's
// status), with the numbers of the design's example (§7.10); names are made up.
const at = (clock) => new Date(`2026-12-21T${clock}+08:00`).toISOString();
const PLAN = { planId: "p-20261221", version: 2 };
const PAPER = {
  simulated: true, today: "2026-12-21", asOf: at("10:42:00"), readable: true, error: null, damagedLines: { ledger: 0, settings: 0 },
  capitalCents: 10_000_000, totalCents: 10_295_400, cashCents: 3_990_900, availableCents: 2_058_600,
  positionPct: 61.2, todayPct: 3, totalPct: 2.95, closedCount: 0, stopped: false, locks: { daily: false, drawdown: false },
  settings: { maxNames: 3, nameShare: [1, 3], dailyLossPct: 3, drawdownPct: 15 },
  positions: [
    { symbol: "sz000796", name: "丙股份", qty: 4500, sellableQty: 4500, costCents: 660, lastCents: 726, pct: 10, board: "封着", boughtToday: false,
      rules: [{ kind: "at", text: "09:35 没封板就卖" }, { kind: "stop", text: "跌到 6.20 就卖" }, { kind: "days", text: "最多拿 2 天" }], fallback: false, from: PLAN },
    { symbol: "sh600100", name: "甲股份", qty: 4500, sellableQty: 0, costCents: 675, lastCents: 675, pct: 0, board: "封着", boughtToday: true,
      rules: [{ kind: "noSeal", text: "收盘没板明天卖" }, { kind: "stop", text: "跌到 6.41 就卖" }, { kind: "days", text: "最多拿 3 天" }], fallback: false, from: PLAN },
  ],
  orders: [
    { id: "2026-12-21:buy.sz000200.plan:1", at: at("09:15:00"), side: "buy", symbol: "sz000200", name: "乙股份", qty: 2600, priceCents: 743, how: "竞价排板", by: "plan",
      status: "排队中", why: "开盘一字，竞价没排到，还在板上排", aheadShares: 28_000_000, cancelRequested: false, fills: [] },
    { id: "2026-12-21:buy.sh600100.plan:1", at: at("09:47:12"), side: "buy", symbol: "sh600100", name: "甲股份", qty: 4500, priceCents: 675, how: "打板", by: "plan",
      status: "已成交", why: "10:30 前首封才买", aheadShares: null, cancelRequested: false,
      fills: [{ at: at("09:51:03"), priceCents: 675, qty: 4500, how: "排队排到", feesCents: 76 }] },
  ],
  notices: [],
  watch: { state: "watching", since: null, stepMs: 3000, pausedUntil: null, symbols: ["sz000796", "sh600100", "sz000200"], recordOnly: false, tapeSymbols: [], gaps: [], text: "盯盘中" },
};
const paperView = (change = {}) => ({ ...copy(PAPER), ...change });
const STOPPED = { record: { kind: "control", what: "stop" }, duplicate: false };

test("the paper account is the default and says it is simulated", async (t) => {
  const f = fixture(t, (url) => (url === "/api/paper" ? PAPER : VIEW));
  f.page.setActive(true); await settle();
  assert.deepEqual(f.reads().map((c) => c.url), ["/api/paper"], "the default reads the paper account, not the owner's holdings");
  const html = f.page.render();
  // The two sub-pages, the paper account first and current; 停手 on the same row.
  assert.match(html, /^<div class="hd-bar"><nav class="hd-subs" aria-label="持仓里的两页"><a href="#holdings" aria-current="page">模拟账户<\/a><a href="#holdings\/mine">我自己的成交<\/a><\/nav><button type="button" class="pa-act" data-holdings="paper-stop">停手<\/button><\/div>/);
  // The account: always marked 模拟账户, and the line that says the fills are simulated.
  assert.match(html, /<section class="pa-account" aria-label="模拟账户"><div class="pa-head"><span class="pa-tag">模拟账户<\/span><span>本金 <span class="n">100,000<\/span><\/span><\/div>/);
  assert.match(html, /<div><span>总资产<\/span><b class="n">102,954<\/b><\/div>/);
  assert.match(html, /<div><span>仓位<\/span><b class="n">61%<\/b><\/div><div><span>今天<\/span><b class="n up">\+3\.0%<\/b><\/div><div><span>累计<\/span><b class="n up">\+3\.0%<\/b>/);
  assert.match(html, /<p>这是系统的模拟账户，成交是模拟的。可用 = 现金减去场内还没成交的买单占着的钱。<\/p><\/section>/);
  // 手里的: each holding with where it came from, how many at what cost, the price, its board and how it is sold.
  assert.match(html, /<h2>手里的<\/h2>[\s\S]*<th scope="row"><b>丙股份<\/b><small>来自 12-21 预案第 2 版<\/small><\/th><td class="n">4,500 股<small>成本 6\.60<\/small><\/td><td class="n pa-num">7\.26<small class="up">\+10\.0%<\/small><\/td><td><span class="pa-board is-up">封着<\/span><\/td><td>09:35 没封板就卖；跌到 6\.20 就卖；最多拿 2 天<\/td>/);
  // Bought today: it cannot be sold, and says so in both places.
  assert.match(html, /<b>甲股份<\/b>[\s\S]*<td class="n pa-num">6\.75<small>0\.0%<\/small><\/td><td><span class="pa-board is-up">封着<\/span><small>今天买的，明天才能卖<\/small><\/td><td>收盘没板明天卖；跌到 6\.41 就卖；最多拿 3 天<\/td><td><span class="pa-later">明天才能卖<\/span><\/td>/);
  assert.match(html, /<h2>今天的委托和成交<\/h2>/);
  assert.match(html, /<button type="button" class="pa-reset" data-holdings="paper-reset">重开账户<\/button><span>点了要再确认一次，旧账本改名留着<\/span>/);
  // Nothing of the owner's own page.
  assert.doesNotMatch(html, /手里的票|记一笔|最近的记录/);
});

test("the paper account reads every 5 s while shown, never two at once, and stops when left or hidden", async (t) => {
  const pending = [];
  let hold = false;
  const f = fixture(t, () => (hold ? new Promise((resolve) => pending.push(resolve)) : copy(PAPER)));
  const clock = fakeClock(t);
  f.page.setActive(true); await settle();
  assert.equal(f.reads().length, 1);
  clock.tick(4999); await settle();
  assert.equal(f.reads().length, 1);
  clock.tick(1); await settle();
  assert.equal(f.reads().length, 2);
  f.visibility(true);
  clock.tick(60000); await settle();
  assert.equal(f.reads().length, 2, "hidden: none");
  f.visibility(false); await settle();
  assert.equal(f.reads().length, 3, "shown again: one at once");
  hold = true;
  clock.tick(5000); await settle();
  clock.tick(20000); f.visibility(false); await settle();
  assert.equal(f.reads().length, 4, "one out at a time");
  pending[0](copy(PAPER)); await settle();
  clock.tick(5000); await settle();
  assert.equal(f.reads().length, 5);
  assert.equal(f.reads().at(-1).o.signal.aborted, false);
  f.page.setActive(false);
  assert.equal(f.reads().at(-1).o.signal.aborted, true, "leaving cancels the read still out");
  clock.tick(60000); f.visibility(false); await settle();
  assert.equal(f.reads().length, 5);
  assert.ok(f.reads().every((c) => c.url === "/api/paper"));
});

test("under 30 closed trades the cumulative says 才 N 笔，说明不了什么", async (t) => {
  let view = paperView();
  const f = fixture(t, () => view);
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /<div><span>累计<\/span><b class="n up">\+3\.0%<\/b><small>才 0 笔了结，说明不了什么<\/small><\/div>/);
  view = paperView({ closedCount: 29, totalPct: -1.26 });
  f.visibility(false); await settle();
  assert.match(f.page.render(), /<div><span>累计<\/span><b class="n down">−1\.3%<\/b><small>才 29 笔了结，说明不了什么<\/small><\/div>/);
  view = paperView({ closedCount: 30 });
  f.visibility(false); await settle();
  const html = f.page.render();
  assert.match(html, /<div><span>累计<\/span><b class="n up">\+3\.0%<\/b><\/div>/);
  assert.doesNotMatch(html, /说明不了什么/);
});

test("available cash is in brackets after the cash", async (t) => {
  let view = paperView();
  const f = fixture(t, () => view);
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /<div><span>现金（可用）<\/span><b class="n">39,909<small>（20,586）<\/small><\/b><\/div>/);
  // An account that cannot be read: dashes, and no 停手 (重开 is the way out).
  view = paperView({ readable: false, error: "账本有 1 行读不出来", capitalCents: null, totalCents: null, cashCents: null, availableCents: null,
    positionPct: null, todayPct: null, totalPct: null, closedCount: null, stopped: null, locks: null, positions: [], orders: [], notices: ["账本有 1 行读不出来"] });
  f.visibility(false); await settle();
  const html = f.page.render();
  assert.match(html, /<span>本金 <span class="n">—<\/span><\/span>[\s\S]*<div><span>总资产<\/span><b class="n">—<\/b><\/div><div><span>现金（可用）<\/span><b class="n">—<\/b><\/div><div><span>仓位<\/span><b class="n">—<\/b><\/div><div><span>今天<\/span><b class="n">—<\/b><\/div><div><span>累计<\/span><b class="n">—<\/b><\/div>/);
  assert.doesNotMatch(html, /paper-stop|paper-resume|说明不了什么/);
  assert.match(html, /data-holdings="paper-reset">重开账户</);
  assert.match(html, /<p class="wb-empty">现在手里没有票。<\/p>[\s\S]*<p class="wb-empty">今天还没有委托。<\/p>/);
});

test("each notice from the view is a line at the top", async (t) => {
  const evil = '<img src=x onerror=1>"';
  let view = paperView({
    notices: ["停手开着：不开新仓，手里的照卖法走", "这段时间没盯盘：10:01:12–10:04:30", evil],
    watch: { ...PAPER.watch, state: "slow", stepMs: 6000, text: "盯盘变慢了" },
  });
  const f = fixture(t, (url, o) => (o?.method === "POST" ? { record: {}, duplicate: false } : view));
  f.page.setActive(true); await settle();
  let html = f.page.render();
  // Under the account, above 手里的: the watch first, then each of the view's, in order and escaped.
  assert.match(html, /<\/section><p class="wb-warn"><span>盯盘变慢了：行情回得慢，现在 6 秒看一眼。<\/span><\/p><p class="wb-warn"><span>停手开着：不开新仓，手里的照卖法走。<\/span><\/p><p class="wb-warn"><span>这段时间没盯盘：10:01:12–10:04:30。<\/span><\/p><p class="wb-warn"><span>&lt;img src=x onerror=1&gt;&quot;。<\/span><\/p><section class="pa-sec"><h2>手里的<\/h2>/);
  assert.doesNotMatch(html, /<img/);
  // A watch that is down says from when; one that is fine or idle says nothing.
  view = paperView({ watch: { ...PAPER.watch, state: "down", text: "盯盘断了，从 10:01:12 起；腾讯连着不回，10:11:12 再问" } });
  f.visibility(false); await settle();
  assert.match(f.page.render(), /<p class="wb-warn"><span>盯盘断了，从 10:01:12 起；腾讯连着不回，10:11:12 再问。<\/span><\/p>/);
  view = paperView({ watch: { ...PAPER.watch, state: "idle", text: "现在不是盯盘的时候" } });
  f.visibility(false); await settle();
  assert.doesNotMatch(f.page.render(), /wb-warn/);
  // The drawdown gate's line carries its 恢复.
  view = paperView({ locks: { daily: false, drawdown: true }, notices: ["回撤闸锁了：总资产到了最高结算净值的 85% 以下，不开新仓，等你点“恢复”"] });
  f.visibility(false); await settle();
  html = f.page.render();
  assert.match(html, /<p class="wb-warn"><span>回撤闸锁了：总资产到了最高结算净值的 85% 以下，不开新仓，等你点“恢复”。<\/span><button type="button" data-holdings="paper-drawdown">恢复<\/button><\/p>/);
  f.click("paper-drawdown"); await settle();
  assert.equal(f.posts()[0].url, "/api/paper/gates/drawdown/resume");
  assert.deepEqual(JSON.parse(f.posts()[0].o.body), { opId: "op-1" });
  // A read that fails keeps the last account and says so; with none, a plain line.
  view = httpError(503, null);
  f.visibility(false); await settle();
  assert.match(f.page.render(), /<p class="wb-warn"><span>模拟账户这次没读出来，下面是上一次的。<\/span><\/p>[\s\S]*丙股份/);
  const g = fixture(t, () => httpError(503, null));
  g.page.setActive(true); await settle();
  assert.match(g.page.render(), /<p class="wb-warn"><span>模拟账户暂时读不出来，稍后再试。<\/span><\/p>/);
});

test("today's orders show their status and why", async (t) => {
  const order = (n, status, change = {}) => ({
    id: `2026-12-21:sell.sz000796.rule:${n}`, at: at(`10:0${n}:00`), side: "sell", symbol: "sz000796", name: "丙股份", qty: 4500, priceCents: 620,
    how: "跌到就卖", by: "rule", status, why: "跌到 6.20 就卖", aheadShares: null, cancelRequested: false, fills: [], ...change,
  });
  const view = paperView({
    orders: [
      ...PAPER.orders,
      order(1, "已撤", { why: "所有者撤单", fills: [{ at: at("10:01:03"), priceCents: 619, qty: 1200, how: "吃买盘", feesCents: 5 }] }),
      order(2, "过期", { why: "过期" }),
      order(3, "部分成交", { fills: [{ at: at("10:03:03"), priceCents: 620, qty: 1000, how: "吃买盘", feesCents: 5 }, { at: at("10:03:06"), priceCents: 618, qty: 500, how: "吃买盘", feesCents: 2 }] }),
      order(4, "压着", { how: "所有者卖掉", why: "所有者卖掉" }),
      order(5, "在竞价里", { how: "所有者卖掉", why: "所有者卖掉", cancelRequested: true }),
      { id: "2026-12-21:buy.sh600200.plan:1", at: at("10:05:00"), side: "buy", symbol: "sh600200", name: null, qty: null, priceCents: null, how: null, by: "plan",
        status: "没下单", why: "已经拿着 3 只了", aheadShares: null, fills: [] },
    ],
  });
  const f = fixture(t, () => view);
  f.page.setActive(true); await settle();
  const html = f.page.render();
  // 时刻, 委托 (side, stock, how many @ what price, how), 状态 (in bold) and its why; 撤单 while in the market.
  assert.match(html, /<tr><td class="n">09:15:00<\/td><td><b>买 乙股份<\/b>　<span class="n">2,600<\/span> 股 @<span class="n">7\.43<\/span><small>（竞价排板）<\/small><\/td><td><b>排队中<\/b>　开盘一字，竞价没排到，还在板上排，前面还有 28 万手<\/td><td><button type="button" class="pa-act" data-holdings="paper-cancel" data-id="2026-12-21:buy\.sz000200\.plan:1">撤单<\/button><\/td><\/tr>/);
  assert.match(html, /<tr><td class="n">09:47:12<\/td><td><b>买 甲股份<\/b>　<span class="n">4,500<\/span> 股 @<span class="n">6\.75<\/span><small>（打板）<\/small><\/td><td><b>已成交<\/b>　09:51:03，排队排到<\/td><td><\/td><\/tr>/);
  assert.match(html, /<td><b>已撤<\/b>　所有者撤单，撤之前成交了 1,200 股<\/td><td><\/td>/);
  assert.match(html, /<td><b>过期<\/b><\/td><td><\/td>/, "a why that only repeats the status is not said twice");
  assert.match(html, /<td><b>部分成交<\/b>　跌到 6\.20 就卖，成交了 1,500 股：10:03:03 起 2 笔，均价 6\.19，吃买盘<\/td><td><button type="button" class="pa-act" data-holdings="paper-cancel" data-id="2026-12-21:sell\.sz000796\.rule:3">撤单<\/button><\/td>/);
  // The owner's own sell: its how and why are the same words, said once.
  assert.match(html, /<td><b>卖 丙股份<\/b>　<span class="n">4,500<\/span> 股 @<span class="n">6\.20<\/span><small>（所有者卖掉）<\/small><\/td><td><b>压着<\/b><\/td><td><button type="button" class="pa-act" data-holdings="paper-cancel" data-id="2026-12-21:sell\.sz000796\.rule:4">撤单<\/button><\/td>/);
  // Not placed: no quantity or price, the code for a name, and why.
  assert.match(html, /<tr><td class="n">10:05:00<\/td><td><b>买 sh600200<\/b><\/td><td><b>没下单<\/b>　已经拿着 3 只了<\/td><td><\/td><\/tr>/);
  // The owner asked to cancel at a time the exchange takes none: it waits, as the view says (so a reload keeps it).
  assert.match(html, /<td><b>在竞价里<\/b><\/td><td><span class="pa-later">等能撤时撤<\/span><\/td><\/tr>/);
  assert.equal(html.match(/data-holdings="paper-cancel"/g).length, 3, "撤单 only on the orders still in the market and not already asked");
  assert.match(html, /<p class="wb-cap">状态是这些里的一个：压着（到 09:30 或 13:00 才报出去）、在竞价里、排队中（前面还有多少）、挂着、部分成交、已成交（怎么成交的）、已撤、过期、没下单（为什么）。还在场内的单子每张一个“撤单”。<\/p>/);
});

test("stop, cancel and sell go out with the token and one opId, sell and reset ask twice", async (t) => {
  let answer = () => STOPPED;
  let view = paperView();
  const f = fixture(t, (url, o) => (o?.method === "POST" ? answer(url) : view));
  f.page.setActive(true); await settle();
  // 停手: one click, the token, one opId; the account is read again after the answer.
  f.click("paper-stop"); await settle();
  assert.equal(f.posts()[0].url, "/api/paper/stop");
  assert.equal(f.posts()[0].o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(f.posts()[0].o.body), { opId: "op-1" });
  assert.deepEqual(f.toasts, ["停手了：不开新仓，手里的照卖法走。"]);
  assert.equal(f.reads().length, 2);
  // Stopped, the button is 恢复.
  view = paperView({ stopped: true });
  f.visibility(false); await settle();
  assert.match(f.page.render(), /<button type="button" class="pa-act" data-holdings="paper-resume">恢复<\/button><\/div>/);
  f.click("paper-resume"); await settle();
  assert.deepEqual([f.posts()[1].url, JSON.parse(f.posts()[1].o.body)], ["/api/paper/resume", { opId: "op-2" }]);
  // 撤单 with no answer keeps its opId for the retry; the next order gets its own.
  const id = PAPER.orders[0].id;
  answer = () => { throw new TypeError("fetch failed"); };
  f.click("paper-cancel", { id }); await settle();
  assert.match(f.page.render(), /<h2>今天的委托和成交<\/h2><p class="wb-warn" role="alert"><span>没收到回音（网络不通或服务太慢）。看看账户办没办成，没办成就再点一次。<\/span><\/p>/);
  answer = () => ({ record: {}, cancelled: false, duplicate: false });
  view = paperView({ stopped: true, orders: [{ ...PAPER.orders[0], cancelRequested: true }, PAPER.orders[1]] });
  f.click("paper-cancel", { id }); await settle();
  assert.deepEqual(f.posts().slice(2).map((c) => [c.url, JSON.parse(c.o.body)]), [
    [`/api/paper/orders/${encodeURIComponent(id)}/cancel`, { opId: "op-3" }],
    [`/api/paper/orders/${encodeURIComponent(id)}/cancel`, { opId: "op-3" }],
  ]);
  // A cancel the exchange takes later (09:20–09:30, lunch) is said, and the order waits for it.
  assert.equal(f.toasts.at(-1), "撤单记下了，到能撤的时候就撤。");
  assert.match(f.page.render(), /<td><span class="pa-later">等能撤时撤<\/span><\/td>/);
  // 卖掉 asks first; a double-click's second click and a click elsewhere do not send.
  answer = () => ({ record: {}, order: {}, duplicate: false });
  f.click("paper-sell", { symbol: "sz000796" });
  assert.match(f.page.render(), /<button type="button" class="pa-act is-armed" data-holdings="paper-sell" data-symbol="sz000796">确定卖掉？再点一次<\/button>/);
  f.click("paper-sell", { symbol: "sz000796" }, 2);
  f.clickElsewhere();
  assert.match(f.page.render(), /data-holdings="paper-sell" data-symbol="sz000796">卖掉<\/button>/);
  assert.equal(f.posts().length, 4);
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  assert.deepEqual([f.posts()[4].url, JSON.parse(f.posts()[4].o.body)], ["/api/paper/positions/sz000796/sell", { opId: "op-4" }]);
  assert.equal(f.posts()[4].o.headers["X-Workbench-Token"], "tok");
  assert.equal(f.toasts.at(-1), "下了卖单，看下面的委托。");
  // A refusal says the server's reason under 手里的.
  answer = () => httpError(422, { error: { code: "PAPER_REFUSED", message: "这只的报价不新（最新的是 10:41:02 的），等报价恢复再卖" } });
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  assert.match(f.page.render(), /<h2>手里的<\/h2><p class="wb-warn" role="alert"><span>这只的报价不新（最新的是 10:41:02 的），等报价恢复再卖<\/span><\/p>/);
  assert.equal(JSON.parse(f.posts()[5].o.body).opId, "op-5", "any answer ends an opId");
  // 重开账户 asks first, then sends the confirmation the server wants.
  answer = () => ({ record: { capitalCents: 10_000_000 }, renamedTo: "paper-account-20261221-104200.jsonl", duplicate: false });
  f.click("paper-reset");
  assert.match(f.page.render(), /<button type="button" class="pa-reset is-armed" data-holdings="paper-reset">确定重开？再点一次<\/button>/);
  assert.equal(f.posts().length, 6);
  f.click("paper-reset"); await settle();
  assert.deepEqual([f.posts()[6].url, JSON.parse(f.posts()[6].o.body)], ["/api/paper/reset", { opId: "op-6", confirm: "重开" }]);
  assert.equal(f.toasts.at(-1), "重开了：新账户本金 100,000，旧账本改名留着。");
  // One write at a time: while one is out, the controls are off and nothing else goes.
  let release;
  answer = () => new Promise((resolve) => { release = () => resolve(STOPPED); });
  view = paperView();
  f.visibility(false); await settle();
  f.click("paper-stop"); await settle();
  assert.match(f.page.render(), /data-holdings="paper-stop" disabled>停手/);
  f.click("paper-cancel", { id }); f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  assert.equal(f.posts().length, 8);
  release(); await settle();
  assert.doesNotMatch(f.page.render(), /disabled/);
  // Every request is the paper account's.
  assert.ok(f.calls.every((c) => c.url.startsWith("/api/paper")));
});

test("a holding with no way of selling registered goes by the fallback, and says so", async (t) => {
  const view = paperView();
  view.positions[0] = { ...view.positions[0], fallback: true, from: null, rules: [{ kind: "stop", text: "跌到 5.94 就卖" }, { kind: "days", text: "最多拿 5 天" }],
    board: "炸板", lastCents: null, pct: null };
  view.positions[1] = { ...view.positions[1], board: "跌停", boughtToday: false, sellableQty: 4500, pct: -10, lastCents: 608 };
  const f = fixture(t, () => view);
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /<th scope="row"><b>丙股份<\/b><\/th><td class="n">4,500 股<small>成本 6\.60<\/small><\/td><td class="n pa-num">—<small>—<\/small><\/td><td><span class="pa-board is-broken">炸板<\/span><\/td><td>没登记，走兜底（跌到 5\.94 就卖；最多拿 5 天）<\/td>/);
  assert.match(html, /<td class="n pa-num">6\.08<small class="down">−10\.0%<\/small><\/td><td><span class="pa-board is-down">跌停<\/span><\/td>/);
  assert.equal(html.match(/data-holdings="paper-sell"/g).length, 2);
  assert.match(html, /<p class="wb-cap">“卖掉”要点两次。连续竞价时马上报出去，吃当时的买盘，没卖完的下一眼接着卖；开盘集合竞价时进竞价；09:25–09:30 和午休先压着，到点报出去；09:15 以前和 14:57 以后不能卖。没登记卖法的票走兜底：跌到成本 −10% 就卖，最多拿 5 天。<\/p>/);
});

test("the old page is at #holdings/mine and every old test still passes there", async (t) => {
  const f = fixture(t, (url) => (url === "/api/paper" ? PAPER : VIEW));
  const clock = fakeClock(t);
  f.page.setActive(true, "mine"); await settle();
  assert.deepEqual(f.reads().map((c) => c.url), ["/api/holdings"]);
  const mine = f.page.render("mine");
  assert.match(mine, /^<div class="wb-tiles">[\s\S]*<h1>手里的票<\/h1>[\s\S]*<h2>记一笔<\/h2>[\s\S]*<h2>最近的记录<\/h2>/);
  assert.doesNotMatch(mine, /模拟/);
  // The shell puts the two sub-pages above it, 我自己的成交 current (the mode's note goes between, in app.js).
  assert.equal(holdingsTabs("mine"),
    '<div class="hd-bar"><nav class="hd-subs" aria-label="持仓里的两页"><a href="#holdings">模拟账户</a><a href="#holdings/mine" aria-current="page">我自己的成交</a></nav></div>');
  // Moving to the paper account and back within the tab: each reads only its own, on its own beat.
  f.page.setActive(true); await settle();
  for (let i = 0; i < 6; i++) { clock.tick(5000); await settle(); }
  assert.deepEqual(f.reads().map((c) => c.url), ["/api/holdings", "/api/paper", ...Array(6).fill("/api/paper")]);
  f.page.setActive(true, "mine"); await settle();
  clock.tick(30000); await settle();
  assert.deepEqual(f.reads().slice(8).map((c) => c.url), ["/api/holdings", "/api/holdings"]);
  // Any other sub-route is the paper account.
  f.page.setActive(true, "elsewhere"); await settle();
  assert.equal(f.reads().at(-1).url, "/api/paper");
  assert.match(f.page.render("elsewhere"), /aria-current="page">模拟账户</);
});

// ---- Task 17 fix round 1 ----

test("fix 1a: a write the server already had says so, not the success, and the account is read again", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? { record: {}, duplicate: true } : PAPER));
  f.page.setActive(true); await settle();
  f.click("paper-stop"); await settle();
  assert.deepEqual(f.toasts, ["这一下之前已经办过了。"]);
  assert.equal(f.reads().length, 2);
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  f.click("paper-reset"); f.click("paper-reset"); await settle();
  assert.deepEqual(f.toasts, ["这一下之前已经办过了。", "这一下之前已经办过了。", "这一下之前已经办过了。"]);
  assert.equal(f.reads().length, 4);
});

test("fix 1b: an opId kept after no answer serves the retry, 卖掉 too, until a read made after it lands", async (t) => {
  let down = true;
  const pending = [];
  let hold = false;
  const f = fixture(t, (url, o) => {
    if (o?.method === "POST") { if (down) throw new TypeError("fetch failed"); return STOPPED; }
    return hold ? new Promise((resolve) => pending.push(resolve)) : copy(PAPER);
  });
  const opIds = () => f.posts().map((c) => JSON.parse(c.o.body).opId);
  f.page.setActive(true); await settle();
  f.click("paper-stop"); await settle();
  f.click("paper-stop"); await settle();
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  assert.deepEqual(opIds(), ["op-1", "op-1", "op-2", "op-2"], "a retry before any read carries the same opId");
  // A read made after those lands: the owner has seen the account; the next click is a new decision.
  f.visibility(false); await settle();
  down = false;
  f.click("paper-stop"); await settle();
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  assert.deepEqual(opIds().slice(4), ["op-3", "op-4"]);
  // A read already out when the write got no answer does not count.
  hold = true;
  f.visibility(false); await settle();
  down = true;
  f.click("paper-stop"); await settle();
  pending.shift()(copy(PAPER)); await settle();
  hold = false;
  f.click("paper-stop"); await settle();
  assert.deepEqual(opIds().slice(6), ["op-5", "op-5"]);
});

test("fix 3: the drawdown gate's 恢复 follows locks.drawdown alone", async (t) => {
  const text = "回撤闸锁了：总资产到了最高结算净值的 85% 以下，不开新仓，等你点“恢复”";
  let view = paperView({ locks: { daily: false, drawdown: false }, notices: [text] });
  const f = fixture(t, () => view);
  f.page.setActive(true); await settle();
  let html = f.page.render();
  assert.match(html, /<p class="wb-warn"><span>回撤闸锁了：总资产到了最高结算净值的 85% 以下，不开新仓，等你点“恢复”。<\/span><\/p>/);
  assert.doesNotMatch(html, /paper-drawdown/, "not locked: no 恢复, whatever a line says");
  view = paperView({ locks: { daily: false, drawdown: true }, notices: [] });
  f.visibility(false); await settle();
  html = f.page.render();
  assert.match(html, /<p class="wb-warn"><span>回撤闸锁了：不开新仓，等你点“恢复”。<\/span><button type="button" data-holdings="paper-drawdown">恢复<\/button><\/p>/);
  assert.equal(html.match(/paper-drawdown/g).length, 1);
});

test("fix 4: a refusal's line goes with the next read that changes the account, or after 60 s", async (t) => {
  let view = paperView();
  const refused = httpError(422, { error: { code: "PAPER_REFUSED", message: "这只的报价不新，等报价恢复再卖" } });
  const f = fixture(t, (url, o) => (o?.method === "POST" ? refused : view));
  const clock = fakeClock(t);
  const line = /<h2>手里的<\/h2><p class="wb-warn" role="alert"><span>这只的报价不新，等报价恢复再卖<\/span><\/p>/;
  f.page.setActive(true); await settle();
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  assert.match(f.page.render(), line);
  // Reads that only move the prices keep it.
  view = paperView({ totalCents: 10_300_000, positions: PAPER.positions.map((p) => ({ ...p, lastCents: p.lastCents + 1 })) });
  clock.tick(5000); await settle();
  assert.equal(f.reads().length, 3);
  assert.match(f.page.render(), line);
  // The account changes (the queued buy filled): it goes.
  view = paperView({ orders: [{ ...PAPER.orders[0], status: "已成交", fills: [{ at: at("10:43:00"), priceCents: 743, qty: 2600, how: "排队排到", feesCents: 5 }] }, PAPER.orders[1]] });
  clock.tick(5000); await settle();
  assert.doesNotMatch(f.page.render(), /role="alert"/);
  // Nothing changes: it goes after 60 s.
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  clock.tick(55000); await settle();
  assert.match(f.page.render(), line);
  clock.tick(5000); await settle();
  assert.doesNotMatch(f.page.render(), /role="alert"/);
});

// ---- Task 17 fix round 2 ----

test("fix 2.1: a refusal's line is measured from the read after it, so a change already on its way does not take it", async (t) => {
  let view = paperView();
  const filled = { ...PAPER.orders[0], status: "已成交", fills: [{ at: at("10:43:00"), priceCents: 743, qty: 2600, how: "排队排到", feesCents: 5 }] };
  const f = fixture(t, (url, o) => {
    if (o?.method !== "POST") return view;
    // While the 卖掉 was out, an unrelated order filled: the write's own reload shows it.
    view = paperView({ orders: [filled, PAPER.orders[1]] });
    return httpError(422, { error: { code: "PAPER_REFUSED", message: "这只的报价不新，等报价恢复再卖" } });
  });
  const line = /<h2>手里的<\/h2><p class="wb-warn" role="alert"><span>这只的报价不新，等报价恢复再卖<\/span><\/p>/;
  f.page.setActive(true); await settle();
  f.click("paper-sell", { symbol: "sz000796" }); f.click("paper-sell", { symbol: "sz000796" }); await settle();
  assert.equal(f.reads().length, 2, "the write's reload landed");
  assert.match(f.page.render(), line, "the reload set the baseline; it is not a change");
  f.visibility(false); await settle();
  assert.match(f.page.render(), line);
  view = paperView({ orders: [filled, PAPER.orders[1]], stopped: true });
  f.visibility(false); await settle();
  assert.doesNotMatch(f.page.render(), /role="alert"/, "a later change takes it");
});

test("fix 2.4: a line made before any good read is measured from the first good read", async (t) => {
  let view = httpError(503, null);
  const f = fixture(t, (url, o) => (o?.method === "POST" ? (() => { throw new TypeError("fetch failed"); })() : view));
  f.page.setActive(true); await settle();
  f.click("paper-stop"); await settle();
  const line = /<p class="wb-warn" role="alert"><span>没收到回音（网络不通或服务太慢）。看看账户办没办成，没办成就再点一次。<\/span><\/p>/;
  assert.match(f.page.render(), line);
  view = paperView();
  f.visibility(false); await settle();
  assert.match(f.page.render(), line, "the first good read is the baseline, not a change");
  view = paperView({ stopped: true });
  f.visibility(false); await settle();
  assert.doesNotMatch(f.page.render(), /role="alert"/);
});

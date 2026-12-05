// The holdings page: what the owner holds, and a hand record of each buy and
// sell they report. The workbench never places orders: 记下 appends the fill
// the owner typed to the server's ledger, and 撤销 appends a void. Every write
// carries an opId, kept until an HTTP answer comes, so a retry never records
// twice. Holdings data stays on this page: it is rendered here and handed to
// nothing else.
import { esc, readJson, writeJson } from "./page-io.js";

const HOLDINGS = "/api/holdings";
const POLL_MS = 30000;
// How long the line about the write just taken stays, unless typing retires it first.
const DONE_MS = 60000;
const CHINA_OFFSET_MS = 8 * 3600000;
const MINUS = "−";
const SIDES = [["buy", "买入"], ["sell", "卖出"]];
// Form controls by id, and the key each one fills in the page's copy of the form.
const TRADE_FIELDS = { "trade-symbol": "symbol", "trade-qty": "qty", "trade-price": "price", "trade-fee": "fee", "trade-date": "date" };
const OPENING_FIELDS = { "opening-cash": "cash", "opening-positions": "positions" };
const BLANK_TRADE = { symbol: "", qty: "", price: "", fee: "", date: null }; // date null: the view's quote day
const BLANK_OPENING = { cash: "", positions: "" };
const CONFIRM_VOID = "确定撤销？再点一次";
const EMPTY = "还没有记录。先记期初的现金和已有持仓，或者直接记第一笔成交。";
const REMINDER_SOURCES = '提醒只来自三处：打法写明的卖出规则、交易所的规则、消息页标了"注意"的公告。';
const NO_ORDERS = "工作台不下单，只记你告诉它的成交。记错了可以撤销，不能改。";
const NO_QUOTES = "行情暂时拿不到，盈亏先不算。";
const NO_CALENDAR = "交易日历只核实到 2026-12-31，价格日期没法核对。";
const NEGATIVE_CASH = "现金算出来是负的，检查一下期初现金。";
const BROKEN = "成交记录对不上：";
const NOT_READ = "持仓暂时读不出来，稍后再试。";
const STALE = "持仓这次没读出来，下面是上一次的。";
const NO_ANSWER = '没记上，网络不通。再点一次"记下"会接着记这一笔，不会重复。';
const VOID_NO_ANSWER = "没撤销上，网络不通。再撤销一次会接着撤销这一笔，不会重复。";
const NOT_RECORDED = "没记上，稍后再试。";
const NOT_VOIDED = "没撤销上，稍后再试。";
const NO_DATE = "成交日期要填。";
const NO_FEE = "费用要是数字。";
const NO_CASH = "期初现金要填一个不小于 0 的数。";
const FILL_TRADE = "先把证券、数量和成交价填上。";
const FILL_CASH = "先填期初的现金。";
const RECORDED = "记下了。";
const VOIDED = "撤销了。";
const DUPLICATE = "这一笔之前已经记过了，没有重复记。";
const NOT_REFRESHED = "（列表暂时没刷新，不用再记一次。）";

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const list = (value) => (Array.isArray(value) ? value : []);
const cls = (name) => (name ? ` class="${name}"` : "");
const isDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
// Half away from zero after dropping binary noise.
const round = (value, digits) => (Math.sign(value) * Math.round(Number((Math.abs(value) * 10 ** digits).toPrecision(12)))) / 10 ** digits;
const tone = (value, digits = 1) => (!finite(value) ? "" : round(value, digits) > 0 ? "up" : round(value, digits) < 0 ? "down" : "");
const percentOf = (ratio) => (finite(ratio) ? ratio * 100 : null);
function pct(value) {
  if (!finite(value)) return "—";
  const r = round(value, 1);
  return `${r > 0 ? "+" : r < 0 ? MINUS : ""}${Math.abs(r).toFixed(1)}%`;
}
const price = (value) => (finite(value) ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—");
// Whole yuan with separators; a result (`signed`) shows "+" when above zero.
function money(value, signed = false) {
  if (!finite(value)) return "—";
  const r = round(value, 0);
  return `${r < 0 ? MINUS : r > 0 && signed ? "+" : ""}${Math.abs(r).toLocaleString("en-US")}`;
}
// A typed amount as a number: plain digits with at most one decimal point, or
// null (sent as is: the server then says what is wrong with it).
function toNumber(text) {
  const plain = String(text ?? "").trim();
  return /^\d+(\.\d+)?$/.test(plain) ? Number(plain) : null;
}
// Beijing's calendar day of an ISO instant, and its time of day.
function chinaDate(iso) {
  const time = Date.parse(iso ?? "");
  return Number.isFinite(time) ? new Date(time + CHINA_OFFSET_MS).toISOString().slice(0, 10) : null;
}
function clock(iso) {
  const date = new Date(iso ?? "");
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(date);
}
const sentence = (text) => (/[。！？]$/.test(text) ? text : `${text}。`);
// The ledger's own reason may already open with the lead-in.
const brokenText = (message) => (String(message ?? "").startsWith(BROKEN) ? String(message) : BROKEN + String(message ?? ""));
const isView = (data) => Array.isArray(data?.positions) && Array.isArray(data.records);
// "今天买入" stands in for the days only when the position itself began today.
function heldFor(position) {
  if (position.boughtToday === true && !(position.holdDays > 0)) return "今天买入";
  return finite(position.holdDays) ? `持有 ${position.holdDays} 天` : "";
}

/**
 * `timers` ({ setTimeout, clearTimeout }) runs the 30 s poll and the 60 s the
 * line about a write stays; tests pass a hand clock.
 */
export function createHoldingsPage({ onChange, toast, getToken, newOpId = () => crypto.randomUUID(), timers = globalThis }) {
  const state = {
    active: false, view: null, failed: false, loading: false,
    side: "buy", trade: { ...BLANK_TRADE }, opening: { ...BLANK_OPENING },
    busy: false, // a write is out: one at a time across the page
    armed: null, // the record whose 撤销 waits for its confirming click
    notes: { trade: null, opening: null, records: null }, // what the last write said, where it was made
    done: null, // the write the server just took: { where, text, from, stale }
  };
  // The opId of each operation, kept until an HTTP answer comes for it.
  const ops = { trade: null, opening: null, voids: new Map() };
  let timer, doneTimer, readId = 0, reading = null;
  const changed = () => { if (state.active) onChange(); };
  // The line about the last write goes: the owner started a new entry, or its time ran out.
  function retireDone() {
    timers.clearTimeout(doneTimer);
    if (!state.done) return;
    state.done = null;
    changed();
  }
  const say = (where, text) => { state.notes[where] = text; changed(); };
  // An untouched date box holds the quote day (Friday on a weekend), else today.
  // The server moves a non-trading day (an empty ledger on a weekend) back to the last session.
  const defaultDate = () => {
    const view = state.view;
    if (isDate(view?.defaultTradeDate)) return view.defaultTradeDate;
    return (isDate(view?.resultDate) ? view.resultDate : view?.today) ?? "";
  };

  // ---- reading ----

  function schedule() {
    timers.clearTimeout(timer);
    if (state.active && !document.hidden) timer = timers.setTimeout(poll, POLL_MS);
  }
  // A new read aborts the one it replaces; leaving the page aborts it too.
  async function readView() {
    timers.clearTimeout(timer);
    const id = ++readId;
    reading?.abort();
    const controller = (reading = new AbortController());
    state.loading = true;
    let data = null;
    try {
      data = await readJson(HOLDINGS, { signal: controller.signal });
      if (!isView(data)) data = null;
    } catch { /* counted as a failed read below */ }
    if (id !== readId) return;
    reading = null;
    // A read started after a write's answer says whether the list shows it:
    // a failed one adds the "not refreshed" note to its line, a good one takes it away.
    if (state.done && id >= state.done.from) state.done.stale = !data;
    if (data) state.view = data;
    state.failed = !data;
    state.loading = false;
    changed();
    schedule();
  }
  // The timer's and 刷新's read: skipped while one is already out.
  const poll = () => (state.active && !state.loading ? readView() : Promise.resolve());
  // After a write the read already out may predate it: it is replaced.
  const reload = () => (state.active ? readView() : Promise.resolve());

  // ---- writing ----

  // The answer, or null when none came (offline, timed out, or no token to send).
  // What an earlier attempt said there goes as this one starts.
  async function send(where, url, body) {
    try {
      state.notes[where] = null;
      state.busy = true;
      changed();
      return await writeJson("POST", url, body, { getToken });
    } catch {
      return null;
    } finally {
      state.busy = false;
    }
  }
  // An answer ends the operation: a refusal is said where it was made, and the
  // holdings are read again (a 409 means an earlier attempt did land).
  function answered(where, result, fallback) {
    state.notes[where] = result.ok ? null : result.message ?? fallback;
    changed();
    reload();
  }
  // A write the server took is said at once, in a toast and in a line under its
  // control, so knowing it is in never rests on the read that follows. The line
  // stays until the owner starts typing a new entry or 60 seconds pass.
  function took(where, data, confirmation, line) {
    const duplicate = data?.duplicate === true;
    if (!duplicate) toast(confirmation);
    const warnings = list(data?.warnings).filter(isText);
    if (warnings.length) toast(sentence(warnings.join("；")));
    timers.clearTimeout(doneTimer);
    state.done = { where, text: duplicate ? DUPLICATE : line, from: readId + 1, stale: false };
    doneTimer = timers.setTimeout(retireDone, DONE_MS);
  }
  // The form as the page shows it; the page's copy follows, so a re-render keeps it.
  function readForm(fields, values) {
    for (const [id, key] of Object.entries(fields)) {
      const el = document.querySelector(`#${id}`);
      if (el) values[key] = String(el.value ?? "");
    }
    return values;
  }

  // A form the page can see is empty is refused here, with no request; that
  // does not touch the line about the entry just recorded.
  async function recordTrade() {
    const form = readForm(TRADE_FIELDS, state.trade);
    if (![form.symbol, form.qty, form.price].every(isText)) return say("trade", FILL_TRADE);
    const tradeDate = form.date ?? defaultDate();
    if (!isText(tradeDate)) return say("trade", NO_DATE);
    // The fee is optional: a blank box sends none, anything else must be a number.
    const fee = isText(form.fee) ? toNumber(form.fee) : undefined;
    if (fee === null) return say("trade", NO_FEE);
    ops.trade ??= newOpId();
    const body = { opId: ops.trade, side: state.side, symbol: form.symbol.trim(), qty: toNumber(form.qty), price: toNumber(form.price), ...(fee === undefined ? {} : { fee }), tradeDate };
    const result = await send("trade", `${HOLDINGS}/trades`, body);
    if (!result) return say("trade", NO_ANSWER); // the next click resends under the same opId
    ops.trade = null;
    if (result.ok) {
      Object.assign(state, { side: "buy", trade: { ...BLANK_TRADE } });
      const side = SIDES.find(([id]) => id === body.side)[1];
      took("trade", result.data, RECORDED, `刚记下：${side} ${body.symbol} ${body.qty} 股，${price(body.price)}`);
    }
    answered("trade", result, NOT_RECORDED);
  }

  async function recordOpening() {
    const form = readForm(OPENING_FIELDS, state.opening);
    if (!isText(form.cash)) return say("opening", FILL_CASH);
    const cash = toNumber(form.cash);
    if (cash === null) return say("opening", NO_CASH);
    const positions = [];
    for (const line of form.positions.split("\n").map((text) => text.trim()).filter(Boolean)) {
      const [symbol, qty, cost, ...rest] = line.split(/\s+/);
      const holding = { symbol, qty: toNumber(qty), cost: toNumber(cost) };
      if (rest.length || !(holding.qty > 0) || !(holding.cost > 0)) return say("opening", `这一行看不懂：${line}`);
      positions.push(holding);
    }
    ops.opening ??= newOpId();
    const result = await send("opening", `${HOLDINGS}/opening`, { opId: ops.opening, cash, positions });
    if (!result) return say("opening", NO_ANSWER);
    ops.opening = null;
    if (result.ok) {
      state.opening = { ...BLANK_OPENING };
      took("opening", result.data, RECORDED, "刚记下：期初");
    }
    answered("opening", result, NOT_RECORDED);
  }

  // The first click asks; the next single click sends. A double-click's second
  // click is not a confirmation.
  async function voidRecord(id, detail) {
    if (state.armed !== id) {
      state.armed = id;
      changed();
      return;
    }
    if (detail > 1) return;
    state.armed = null;
    const opId = ops.voids.get(id) ?? newOpId();
    ops.voids.set(id, opId);
    const result = await send("records", `${HOLDINGS}/records/${encodeURIComponent(id)}/void`, { opId });
    if (!result) return say("records", VOID_NO_ANSWER);
    ops.voids.delete(id);
    if (result.ok) took("records", result.data, VOIDED, "刚撤销了一笔");
    answered("records", result, NOT_VOIDED);
  }

  // ---- markup ----

  const note = (where) => (state.notes[where] ? `<p class="wb-warn" role="alert"><span>${esc(state.notes[where])}</span></p>` : "");
  const doneLine = (where) =>
    (state.done?.where === where ? `<p class="wb-cap">${esc(state.done.text + (state.done.stale ? NOT_REFRESHED : ""))}</p>` : "");
  const disabled = () => (state.busy ? " disabled" : "");

  function notices() {
    const view = state.view;
    const lines = [];
    if (state.failed) lines.push(view ? STALE : NOT_READ);
    if (view?.ledgerError) lines.push(brokenText(view.ledgerError.message));
    else if (view) {
      if (view.quoteState === "unavailable") lines.push(NO_QUOTES);
      else if (finite(view.incomplete) && view.incomplete > 0) lines.push(`有 ${view.incomplete} 只没有报价，合计不含它们。`);
      if (view.calendarMissing === true) lines.push(NO_CALENDAR);
      if (view.cashNegative === true) lines.push(NEGATIVE_CASH);
    }
    if (finite(view?.damagedLines) && view.damagedLines > 0) lines.push(`成交记录文件里有 ${view.damagedLines} 行读不出来，没有计入。`);
    return lines.map((text) => `<p class="wb-warn"><span>${esc(text)}</span></p>`).join("");
  }

  // The day result is the quote day's: labelled with that day when it is not today.
  function tiles() {
    const view = state.view;
    const tile = (label, value, toneName = "", sub = "") => `<div><span>${esc(label)}</span><b${cls(toneName)}>${value}</b>${sub}</div>`;
    const small = (text, toneName = "") => `<span class="n${toneName ? ` ${toneName}` : ""}">${esc(text)}</span>`;
    const day = isDate(view?.resultDate) && view.resultDate !== view.today ? view.resultDate.slice(5) : "今天";
    if (!view || view.ledgerError) return `<div class="wb-tiles">${["仓位", day, "浮动盈亏", "持有"].map((label) => tile(label, "—")).join("")}</div>`;
    const result = (label, amount, ratio) =>
      tile(label, money(amount, true), tone(amount, 0), finite(amount) ? small(pct(percentOf(ratio)), tone(percentOf(ratio))) : "");
    const share = finite(view.positionRatio) ? `${round(view.positionRatio * 100, 0)}%` : "—";
    return `<div class="wb-tiles">${tile("仓位", share, "", small(`现金 ${money(view.cash)}`))}` +
      `${result(day, view.todayPnl, view.todayPnlPct)}${result("浮动盈亏", view.floatingPnl, view.floatingPct)}` +
      `${tile("持有", `${list(view.positions).length} 只`)}</div>`;
  }

  function holdingRow(position) {
    const change = finite(position.last) ? position.changePercent : null;
    const floating = percentOf(position.floatingPct);
    const held = heldFor(position);
    const reminders = list(position.reminders).filter((reminder) => isText(reminder?.text));
    return `<div class="hd-row"><div><strong>${esc(isText(position.name) ? position.name : position.symbol)}</strong>` +
      `${isText(position.source) ? `<small>${esc(position.source)}</small>` : ""}</div>` +
      `<div>${finite(position.qty) ? position.qty : "—"} 股<small>成本 ${price(position.avgCost)}</small></div>` +
      `<div>${price(position.last)}<small${cls(tone(change))}>${pct(change)}</small></div>` +
      `<div${cls(tone(floating))}>${pct(floating)}${held ? `<small>${held}</small>` : ""}</div>` +
      `<div>${reminders.length ? reminders.map((reminder) => `<span>${esc(reminder.text)}</span>`).join("") : "<span>没有提醒</span>"}</div></div>`;
  }

  function openingForm() {
    return '<h2>记期初</h2><div class="wb-form">' +
      `<label for="opening-cash">现金（元）<input id="opening-cash" class="wb-in" inputmode="decimal" autocomplete="off" required value="${esc(state.opening.cash)}"></label>` +
      '<label for="opening-positions">已有持仓（可以不填）：一行一只，写代码、数量、成本，用空格隔开，例如 002242 500 37.20' +
      `<textarea id="opening-positions" class="wb-in" rows="4" autocomplete="off" spellcheck="false">${esc(state.opening.positions)}</textarea></label>` +
      `<button type="button" class="wb-btn" data-holdings="opening-submit"${disabled()}>记下</button></div>${doneLine("opening")}${note("opening")}`;
  }

  // 手里的票, or the reason there is no list.
  function holdings() {
    const view = state.view;
    const head = "<h1>手里的票</h1>";
    if (!view) return state.failed ? head : `${head}<p class="wb-empty">正在读取持仓。</p>`;
    if (view.ledgerError) return `${head}<p class="wb-empty">成交记录对上之前，这里先不列持仓。</p>`;
    if (view.empty === true) return `${head}<p class="wb-empty">${esc(EMPTY)}</p>${openingForm()}`;
    // The opening form is gone once the opening is in: its "刚记下" line moves up here.
    const opened = doneLine("opening");
    const positions = list(view.positions);
    if (!positions.length) return `${head}${opened}<p class="wb-empty">现在手里没有票。</p>`;
    return `${head}${opened}<div class="hd-head"><div></div><div>数量</div><div>现价</div><div>浮动盈亏</div><div>提醒</div></div>` +
      `${positions.map(holdingRow).join("")}<p class="wb-cap">${esc(REMINDER_SOURCES)}</p>`;
  }

  function tradeForm() {
    const form = state.trade;
    const input = (id, label, value, extra) =>
      `<label for="${id}">${label}<input id="${id}" class="wb-in"${extra} autocomplete="off" value="${esc(value)}"></label>`;
    return '<h2>记一笔</h2><div class="wb-form">' +
      `<div class="wb-seg" role="group" aria-label="买入还是卖出">${SIDES.map(([side, label]) =>
        `<button type="button" data-holdings="side" data-side="${side}" aria-pressed="${state.side === side}">${label}</button>`).join("")}</div>` +
      input("trade-symbol", "证券", form.symbol, ' spellcheck="false" placeholder="6 位代码"') +
      input("trade-qty", "数量", form.qty, ' inputmode="numeric" placeholder="股"') +
      input("trade-price", "成交价", form.price, ' inputmode="decimal" placeholder="元"') +
      input("trade-fee", "费用（可以不填）", form.fee, ' inputmode="decimal" placeholder="元"') +
      `<label for="trade-date">成交日期<input id="trade-date" class="wb-in" type="date" value="${esc(form.date ?? defaultDate())}"></label>` +
      `<button type="button" class="wb-btn" data-holdings="submit"${disabled()}>记下</button></div>${doneLine("trade")}${note("trade")}<p class="wb-cap">${esc(NO_ORDERS)}</p>`;
  }

  function recordItem(record) {
    // An opening is dated by the day its holdings stand as of; with cash only, by the day it was recorded.
    const standsAsOf = record.kind === "opening" && isDate(record.asOf);
    const date = standsAsOf ? record.asOf : record.kind === "opening" ? chinaDate(record.recordedAt) : isDate(record.tradeDate) ? record.tradeDate : null;
    const when = date ? `<time class="n" datetime="${date}">${date === state.view?.today ? "今天" : date.slice(5)}</time>` : '<time class="n">—</time>';
    const side = SIDES.find(([id]) => id === record.side)?.[1];
    const text = record.kind === "opening" ? (standsAsOf ? "<b>期初。</b>截至这天收盘的现金和持仓。" : "<b>期初。</b>现金。")
      : record.kind === "trade" && side
        ? `<b>${side} ${esc(isText(record.name) ? record.name : record.symbol)}。</b><span class="n">${finite(record.qty) ? record.qty : "—"}</span> 股，<span class="n">${price(record.price)}</span>。`
        : "<b>一条看不懂的记录。</b>";
    const action = record.voided === true ? "<span>已撤销</span>"
      : isText(record.id) ? `<button type="button" class="wb-pill" data-holdings="void" data-id="${esc(record.id)}"${disabled()}>${state.armed === record.id ? CONFIRM_VOID : "撤销"}</button>` : "";
    return `<li>${when}<div>${record.voided === true ? `<s>${text}</s>` : text}</div>${action}</li>`;
  }

  function records() {
    const view = state.view;
    const items = list(view?.records);
    const body = !view ? "" : items.length ? `<ol class="wb-feed">${items.map(recordItem).join("")}</ol>` : '<p class="wb-empty">还没有记录。</p>';
    return `<h2>最近的记录</h2>${doneLine("records")}${note("records")}${body}`;
  }

  function render() {
    return `${notices()}${tiles()}<div class="wb-two wide"><section>${holdings()}</section><aside>${tradeForm()}${records()}</aside></div>` +
      `<p class="freshness">更新于 ${esc(state.view ? clock(state.view.asOf) : "—")}<button type="button" data-holdings="refresh">刷新</button></p>`;
  }

  // ---- events ----

  document.addEventListener("click", (event) => {
    const el = event.target?.closest?.("[data-holdings]");
    const action = el && !el.disabled && state.active ? el.dataset.holdings : null;
    // Any click but the confirming one puts a waiting 撤销 back.
    if (state.armed !== null && !(action === "void" && el.dataset.id === state.armed)) {
      state.armed = null;
      changed();
    }
    if (action === "side" && SIDES.some(([side]) => side === el.dataset.side)) {
      state.side = el.dataset.side;
      changed();
    }
    if (action === "refresh") poll();
    if (state.busy) return;
    // A double-click's second click is not a second entry: on this machine the
    // answer to the first can land in between.
    const again = event.detail > 1;
    if (action === "submit" && !again) recordTrade();
    if (action === "opening-submit" && !again && state.view?.empty === true) recordOpening();
    if (action === "void" && isText(el.dataset.id)) voidRecord(el.dataset.id, event.detail ?? 1);
  });
  // Typing is kept so a re-render does not lose it; the first keystroke of a
  // trade or an opening fixes its opId, and retires the line about the last write.
  document.addEventListener("input", (event) => {
    const id = event.target?.id;
    const kind = Object.hasOwn(TRADE_FIELDS, id) ? "trade" : Object.hasOwn(OPENING_FIELDS, id) ? "opening" : null;
    if (!state.active || !kind) return;
    state[kind][(kind === "trade" ? TRADE_FIELDS : OPENING_FIELDS)[id]] = String(event.target.value ?? "");
    ops[kind] ??= newOpId();
    retireDone();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) timers.clearTimeout(timer);
    else poll();
  });

  return {
    render,
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      state.armed = null;
      timers.clearTimeout(timer);
      if (active) {
        poll();
        return;
      }
      // Leaving: the read still out is cancelled, and ignored if it lands.
      readId++;
      reading?.abort();
      reading = null;
      state.loading = false;
    },
  };
}

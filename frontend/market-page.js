// The market page: where the money is, who leads, how the leader is doing
// today. It shows the board the server builds (themes, their leaders, the
// owner's own stocks), the day's strongest industries from the limit-up pool,
// and the selected leader's daily candles. Board data stays on this page:
// other modules get the watchlist codes only.
import { createCoreSectorUI } from "./core-sector-ui.js";
import { INDICES, INDEX_NAMES } from "./market-defaults.js";

const TIMEOUT_MS = 12000;
const HISTORY_TTL_MS = 300000;
const LEGACY_WATCH_KEY = "lunhui.watch.v1";
const MAX_WATCH = 16;
const MAX_THEME_NAME = 12;
const MAX_FOLLOWERS = 12;
const MAIN_BOARD = /^(sh60\d{4}|sz00\d{4})$/;
const MINUS = "−";
const VIEWS = [["mine", "我关注的"], ["top", "今天最强的"]];
const STALE_QUOTES = "行情暂时拿不到，下面是上一次的数据。";
const NO_QUOTES = "行情暂时拿不到。";
const NO_SECTORS = "板块日线暂时拿不到，题材的涨跌分布先不显示。";
const NO_THEMES = '还没有题材。加一个题材，或者去"今天最强的"里点关注。';
const POOL_DOWN = "涨停池暂时拿不到。";
const NOT_SAVED = "没保存上，稍后再试。";

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const list = (value) => (Array.isArray(value) ? value : []);
const cls = (name) => (name ? ` class="${name}"` : "");
// Half away from zero after dropping binary noise.
const round = (value, digits) => (Math.sign(value) * Math.round(Number((Math.abs(value) * 10 ** digits).toPrecision(12)))) / 10 ** digits;
const tone = (value, digits = 1) => (!finite(value) ? "" : round(value, digits) > 0 ? "up" : round(value, digits) < 0 ? "down" : "");
function pct(value, digits = 1) {
  if (!finite(value)) return "—";
  const r = round(value, digits);
  return `${r > 0 ? "+" : r < 0 ? MINUS : ""}${Math.abs(r).toFixed(digits)}%`;
}
const price = (value) => (finite(value) ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—");
const count = (value) => (finite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 0 }) : "—");
// Beijing time of an ISO instant, hours and minutes, with seconds if asked.
function clock(iso, seconds = false) {
  const date = new Date(iso ?? "");
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hourCycle: "h23" }).format(date);
}

const breadthText = (b) => {
  if (!b) return "";
  const missing = b.total - b.up - b.down - b.flat;
  return `样本 ${b.total} 只：${b.up} 涨 ${b.down} 跌${missing > 0 ? `，${missing} 只没数据` : ""}`;
};
const relative = (value) => {
  if (!finite(value)) return "";
  const r = round(value, 1);
  return r === 0 ? "和板块持平" : `比板块${r > 0 ? "强" : "弱"} ${Math.abs(r).toFixed(1)}%`;
};
const streakWords = ({ streak, brokenCount }) => `${streak === 1 ? "首板" : `${streak} 连板`}${brokenCount > 0 ? `，炸过 ${brokenCount} 次` : ""}`;
const themeName = (industry) => [...industry].slice(0, MAX_THEME_NAME).join("");
const share = (part, total) => (finite(part) && total > 0 ? Math.max(0, Math.min(100, (part / total) * 100)) : 0).toFixed(1);
// A quote that is not a live one says so beside its change.
const flag = (row) => (row.quality && row.quality !== "current" && isText(row.qualityLabel) ? `<span class="wb-flag">${esc(row.qualityLabel)}</span>` : "");
const shownChange = (row) => (finite(row.last) ? row.changePercent : null);
const byChange = (a, b) => (!finite(a.changePercent) ? (finite(b.changePercent) ? 1 : 0) : !finite(b.changePercent) ? -1 : b.changePercent - a.changePercent);
const validBar = (bar) => typeof bar?.date === "string" && ["open", "high", "low", "close"].every((key) => finite(bar[key]) && bar[key] > 0);
const isBoard = (data) => Array.isArray(data?.indices) && Array.isArray(data.themes) && Array.isArray(data.others) &&
  data.themes.every((theme) => Array.isArray(theme?.leaders) && Array.isArray(theme.yours) && Array.isArray(theme.followers));
const isPool = (data) => typeof data?.state === "string" && Array.isArray(data.groups) &&
  data.groups.every((group) => isText(group?.industry) && group.leader && Array.isArray(group.members));

// Daily candles drawn like the old market page's chart; colours come from the stylesheet.
function candles(name, bars) {
  const w = 360, h = 200, left = 46, right = w - 6, top = 10, bottom = h - 24;
  const min = Math.min(...bars.map((bar) => bar.low)), max = Math.max(...bars.map((bar) => bar.high));
  const span = Math.max(max - min, max * 0.005, 0.01), lo = min - span * 0.08, hi = max + span * 0.08;
  const x = (i) => left + ((right - left) * (i + 0.5)) / bars.length;
  const y = (value) => top + ((hi - value) / (hi - lo)) * (bottom - top);
  const at = (value) => value.toFixed(1);
  const bw = Math.min(7, ((right - left) / bars.length) * 0.62);
  const grid = [0, 1, 2, 3].map((i) => {
    const value = lo + ((hi - lo) * i) / 3, yy = y(value);
    return `<line x1="${left}" x2="${right}" y1="${at(yy)}" y2="${at(yy)}"/><text x="${left - 6}" y="${at(yy + 4)}" text-anchor="end">${price(value)}</text>`;
  }).join("");
  const body = bars.map((bar, i) =>
    `<g class="${bar.close >= bar.open ? "up" : "down"}"><title>${esc(bar.date)} 开 ${price(bar.open)} 高 ${price(bar.high)} 低 ${price(bar.low)} 收 ${price(bar.close)} 量 ${count(bar.volumeShares)} 股</title>` +
    `<line x1="${at(x(i))}" x2="${at(x(i))}" y1="${at(y(bar.high))}" y2="${at(y(bar.low))}"/>` +
    `<rect x="${at(x(i) - bw / 2)}" y="${at(Math.min(y(bar.open), y(bar.close)))}" width="${at(bw)}" height="${at(Math.max(1, Math.abs(y(bar.open) - y(bar.close))))}"/></g>`).join("");
  const dates = [0, Math.floor((bars.length - 1) / 2), bars.length - 1].map((i, j) =>
    `<text x="${j === 0 ? left : j === 2 ? right : at(x(i))}" y="${h - 6}" text-anchor="${["start", "middle", "end"][j]}">${esc(bars[i].date)}</text>`).join("");
  return `<svg class="wb-candles" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(name)}近 ${bars.length} 个交易日的日 K 线，${esc(bars[0].date)} 至 ${esc(bars.at(-1).date)}">${grid}${body}${dates}</svg>`;
}

export function createMarketPage({
  onChange, toast, openModal, closeModal, getToken,
  storage = globalThis.localStorage,
  coreSectorUI = createCoreSectorUI({ onChange }),
  editTheme = () => {},
}) {
  const state = {
    active: false, view: "mine", paused: false, offline: globalThis.navigator?.onLine === false,
    board: null, boardFailed: false, loading: false,
    pool: null, poolFailed: false,
    theme: null, symbol: null, // the selected theme and leader; the first of each when unset or gone
    reviewOpen: false, following: false, savingWatch: false,
    watch: [], watchLoaded: false,
  };
  const history = new Map(); // code -> { bars, adjustment, at }
  const reads = new Set(); // reads still out, cancelled when the page is left
  let timer, boardId = 0, poolId = 0, historyId = 0, watchId = 0;
  let historyFor = null, historyLoading = false, historyFailed = null;
  const changed = () => { if (state.active) onChange(); };

  const themes = () => list(state.board?.themes);
  const selectedTheme = () => themes().find((theme) => theme.id === state.theme) ?? themes()[0] ?? null;
  const selectedLeader = (theme = selectedTheme()) => theme?.leaders.find((leader) => leader.symbol === state.symbol) ?? theme?.leaders[0] ?? null;

  async function failure(response) {
    let message = null;
    try {
      const body = await response.json();
      if (isText(body?.error?.message)) message = body.error.message.slice(0, 200);
    } catch { /* a plain line is shown instead */ }
    return Object.assign(new Error(`服务响应 ${response.status}`), { userMessage: message });
  }
  async function read(path) {
    const controller = new AbortController();
    const entry = { controller, timeout: setTimeout(() => controller.abort(), TIMEOUT_MS) };
    reads.add(entry);
    try {
      const response = await fetch(path, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw await failure(response);
      return await response.json();
    } finally {
      clearTimeout(entry.timeout);
      reads.delete(entry);
    }
  }
  // A write carries the session's token and is not cancelled when the page is left.
  async function write(path, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(path, {
        method: "PUT", signal: controller.signal, body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", "X-Workbench-Token": String(getToken?.() ?? "") },
      });
      if (!response.ok) throw await failure(response);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (state.active && !state.paused && !state.offline && !document.hidden)
      timer = setTimeout(refresh, state.board?.session?.isOpen ? 15000 : 60000);
  }
  async function refresh() {
    if (!state.active || state.loading) return;
    clearTimeout(timer);
    if (state.offline) return changed();
    const id = ++boardId;
    state.loading = true;
    if (state.view === "top") loadPool();
    changed();
    try {
      const data = await read("/api/market/board");
      if (id !== boardId) return;
      if (!isBoard(data)) throw new Error("行情响应格式异常");
      state.board = data;
      state.boardFailed = false;
    } catch {
      if (id === boardId) state.boardFailed = true;
    } finally {
      if (id === boardId) {
        state.loading = false;
        changed();
        schedule();
        loadHistory(selectedLeader()?.symbol);
      }
    }
  }
  // Starts over now; a board request already out is ignored when it lands.
  function reload() {
    boardId++;
    state.loading = false;
    refresh();
  }
  async function loadPool() {
    const id = ++poolId;
    changed();
    try {
      const data = await read("/api/market/strongest");
      if (id !== poolId) return;
      if (!isPool(data)) throw new Error("涨停池响应格式异常");
      state.pool = data;
      state.poolFailed = false;
    } catch {
      if (id === poolId) state.poolFailed = true;
    } finally {
      if (id === poolId) changed();
    }
  }
  // Daily bars for main-board codes only, kept for 300 seconds.
  async function loadHistory(symbol) {
    if (!symbol || !MAIN_BOARD.test(symbol)) return;
    const cached = history.get(symbol);
    if ((cached && Date.now() - cached.at < HISTORY_TTL_MS) || (historyLoading && historyFor === symbol)) return;
    const id = ++historyId;
    historyFor = symbol; historyLoading = true; historyFailed = null;
    changed();
    try {
      const data = await read(`/api/market/history?symbol=${encodeURIComponent(symbol)}`);
      const bars = list(data?.bars).filter(validBar);
      if (!bars.length) throw new Error("没有日 K");
      history.set(symbol, { bars, adjustment: data.adjustment, at: Date.now() });
    } catch {
      if (id === historyId) historyFailed = symbol;
    } finally {
      if (id === historyId) { historyLoading = false; changed(); }
    }
  }
  async function loadWatch() {
    if (state.watchLoaded) return;
    const id = ++watchId;
    try {
      const data = await read("/api/watchlist");
      if (id !== watchId || !Array.isArray(data?.symbols)) return;
      state.watch = data.symbols.filter((symbol) => typeof symbol === "string");
      state.watchLoaded = true;
      if (data.isDefault === true) await moveBrowserWatch();
    } catch { /* asked again the next time the page opens */ }
  }
  // The old page kept the watchlist in this browser. While the server still
  // has its defaults, a list the old page wrote moves up once.
  async function moveBrowserWatch() {
    let saved;
    try { saved = JSON.parse(storage?.getItem(LEGACY_WATCH_KEY) ?? "null"); } catch { return; }
    if (!Array.isArray(saved) || !saved.every((symbol) => typeof symbol === "string" && MAIN_BOARD.test(symbol))) return;
    const symbols = [...new Set(saved)].slice(0, MAX_WATCH);
    try {
      const result = await write("/api/watchlist", { symbols });
      state.watch = Array.isArray(result?.symbols) ? result.symbols : symbols;
    } catch {
      return; // stays in the browser and is tried again on the next load
    }
    try { storage.removeItem(LEGACY_WATCH_KEY); } catch { /* the server's copy is the one read from now on */ }
    reload();
  }

  async function follow(industry) {
    const group = list(state.pool?.groups).find((item) => item.industry === industry);
    if (!group || state.following) return;
    const member = ({ symbol, name }) => (isText(name) ? { symbol, name } : { symbol });
    const name = themeName(industry);
    const id = `t-${Date.now().toString(36)}`;
    state.following = true;
    changed();
    try {
      await write(`/api/themes/${id}`, {
        name,
        index: null,
        cores: [member(group.leader)],
        followers: group.members.filter((item) => item.symbol !== group.leader.symbol).slice(0, MAX_FOLLOWERS).map(member),
      });
      Object.assign(state, { view: "mine", theme: id, symbol: null });
      toast(`已关注${name}。`);
      reload();
    } catch (error) {
      toast(error.userMessage ?? NOT_SAVED);
    } finally {
      state.following = false;
      changed();
    }
  }
  // The editor gets the theme as saved, not the board's view of it.
  async function openThemeEditor(id) {
    let data;
    try { data = await read("/api/themes"); } catch {
      if (state.active) toast("题材名单暂时读不出来，稍后再试。");
      return;
    }
    const theme = list(data?.themes).find((item) => item?.id === id);
    if (theme) editTheme(theme);
    else { toast("没有这个题材了。"); reload(); }
  }

  const nameOf = (symbol) => {
    const rows = [...themes().flatMap((theme) => [...theme.leaders, ...theme.yours]), ...list(state.board?.others)];
    const name = rows.find((row) => row.symbol === symbol)?.name;
    return isText(name) && name !== symbol ? name : "";
  };
  function editWatch() {
    if (!state.watchLoaded) {
      toast("自选还没读出来，稍后再试。");
      loadWatch();
      return;
    }
    const boxes = state.watch.map((symbol) =>
      `<label><input type="checkbox" data-watch-keep value="${esc(symbol)}" checked> ${esc([nameOf(symbol), symbol.slice(2)].filter(Boolean).join(" "))}</label>`).join("");
    openModal("编辑自选",
      `<p>只放沪深主板股票：沪市 60 开头，深市 00 开头，最多 ${MAX_WATCH} 只。去掉勾就是删掉。</p>` +
      `<div class="wb-form">${boxes}<label for="watch-add">再加几只：输 6 位代码，用空格隔开<input id="watch-add" class="wb-in" autocomplete="off" placeholder="600519 000001"></label></div>` +
      `<p id="watch-error" class="wb-warn" role="alert" hidden></p>`,
      `<button type="button" class="wb-btn plain" data-action="close-modal">取消</button><button type="button" class="wb-btn" data-market-page="save-watch">保存</button>`);
  }
  async function saveWatch() {
    if (state.savingWatch) return;
    const error = document.querySelector("#watch-error");
    const say = (text) => { if (error) { error.textContent = text; error.hidden = false; } };
    const kept = [...document.querySelectorAll("[data-watch-keep]")].filter((box) => box.checked).map((box) => box.value);
    const added = [];
    for (const token of String(document.querySelector("#watch-add")?.value ?? "").split(/[\s,，、]+/).filter(Boolean)) {
      const code = /^\d{6}$/.test(token) ? (token.startsWith("6") ? "sh" : "sz") + token : token.toLowerCase();
      if (!MAIN_BOARD.test(code)) { say(`${token} 不是沪深主板代码：沪市 60 开头，深市 00 开头。`); return; }
      added.push(code);
    }
    const symbols = [...new Set([...kept, ...added])];
    if (symbols.length > MAX_WATCH) { say(`自选最多 ${MAX_WATCH} 只，现在是 ${symbols.length} 只。`); return; }
    state.savingWatch = true;
    try {
      const result = await write("/api/watchlist", { symbols });
      state.watch = Array.isArray(result?.symbols) ? result.symbols : symbols;
      closeModal();
      toast("自选已保存。");
      reload();
    } catch (failed) {
      say(failed.userMessage ?? NOT_SAVED);
    } finally {
      state.savingWatch = false;
    }
  }

  // ---- markup ----

  function notices() {
    const board = state.board;
    const lines = [];
    if (state.offline || state.boardFailed) lines.push(board ? STALE_QUOTES : NO_QUOTES);
    else if (board?.quoteState === "stale") lines.push(STALE_QUOTES);
    else if (board?.quoteState === "unavailable") lines.push(NO_QUOTES);
    if (board?.sectorState === "unavailable") lines.push(NO_SECTORS);
    return lines.map((text) => `<p class="wb-warn"><span>${esc(text)}</span></p>`).join("");
  }
  function indexStrip() {
    const rows = state.board?.indices ?? INDICES.map((symbol) => ({ symbol, name: INDEX_NAMES[symbol], last: null }));
    return `<div class="index-strip">${rows.map((row) => {
      const change = shownChange(row), note = flag(row);
      return `<span><span>${esc(row.name)}</span> <b>${price(row.last)}</b> <span class="n${tone(change, 2) ? ` ${tone(change, 2)}` : ""}">${pct(change, 2)}</span>${note ? ` ${note}` : ""}</span>`;
    }).join("")}</div>`;
  }
  const small = (parts) => {
    const text = parts.filter(isText).join("，");
    return text ? `<small>${esc(text)}</small>` : "";
  };
  const stockRow = (row, nameBlock, fourth) => {
    const change = shownChange(row);
    return `<div class="theme-row"><div>${nameBlock}</div><div>${price(row.last)}</div><div${cls(tone(change))}>${pct(change)}</div><div>${esc(fourth)}${flag(row)}</div></div>`;
  };
  const leaderRow = (row) =>
    stockRow(row, `<span class="leader-pill">龙头</span><strong>${esc(row.name)}</strong>${small([row.streakText, row.held ? "持仓" : ""])}`, relative(row.relativePercent));
  const ownRow = (row) =>
    stockRow(row, `<strong>${esc(row.name)}</strong>${small([row.kind === "holding" ? "持仓" : "自选"])}`, row.kind === "holding" ? row.note : "");
  function themeBlock(theme, selected) {
    const index = theme.index && finite(theme.index.changePercent)
      ? `<span class="n${tone(theme.index.changePercent) ? ` ${tone(theme.index.changePercent)}` : ""}" title="${esc(theme.index.name)}">${pct(theme.index.changePercent)}</span>` : "";
    const breadth = breadthText(theme.breadth);
    return `<div class="theme-head"><button type="button" data-market-page="select" data-theme-id="${esc(theme.id)}" aria-pressed="${selected}">${esc(theme.name)}</button>${index}` +
      `${breadth ? `<span>${esc(breadth)}</span>` : ""}<button type="button" class="wb-pill" data-market-page="edit-theme" data-theme-id="${esc(theme.id)}" aria-label="改${esc(theme.name)}">改</button></div>` +
      `${theme.leaders.map(leaderRow).join("")}${theme.yours.map(ownRow).join("")}`;
  }
  function mineView() {
    const board = state.board;
    if (!board) return state.boardFailed || state.offline ? "" : '<p class="wb-empty">正在读取行情。</p>';
    const selected = selectedTheme();
    return `${isText(board.holdingsNote) ? `<p class="wb-cap">${esc(board.holdingsNote)}</p>` : ""}` +
      (themes().length ? themes().map((theme) => themeBlock(theme, theme.id === selected?.id)).join("") : `<p class="wb-empty">${esc(NO_THEMES)}</p>`) +
      `<div class="theme-head is-others"><span>不在这些题材里的</span><button type="button" class="wb-pill" data-market-page="edit-watch">编辑自选</button></div>` +
      `${list(board.others).map(ownRow).join("")}<p><button type="button" class="wb-btn plain" data-market-page="add-theme">加一个题材</button></p>` +
      '<p class="wb-cap">题材和龙头是你自己定的名单。每个题材下面先是龙头，再是你在这个题材里的持仓和自选。</p>';
  }
  const warnLine = (text) => `<p class="wb-warn"><span>${esc(text)}</span></p>`;
  const stalePool = (receivedAt) => `涨停池这次没拿到，下面是 ${clock(receivedAt)} 的。`;
  function poolRow(group, followed) {
    const leader = group.leader;
    const change = finite(leader.changePercent) ? `<div${cls(tone(leader.changePercent))}>${pct(leader.changePercent)}</div>` : "";
    const action = followed.has(themeName(group.industry)) ? "<small>已关注</small>"
      : `<button type="button" class="wb-pill" data-market-page="follow" data-industry="${esc(group.industry)}" aria-label="关注${esc(group.industry)}"${state.following ? " disabled" : ""}>关注</button>`;
    return `<div class="strongest-row"><div>${esc(group.industry)}</div><div>涨停 ${esc(group.limitUpCount)} 家</div>` +
      `<div><strong>${esc(isText(leader.name) ? leader.name : leader.symbol)}</strong><small>${esc(streakWords(leader))}</small></div>${change}<div>${action}</div></div>`;
  }
  function strongestView() {
    const pool = state.pool;
    if (!pool) return state.poolFailed ? warnLine(POOL_DOWN) : '<p class="wb-empty">正在读取涨停池。</p>';
    const groups = list(pool.groups);
    const notes = [];
    if (state.poolFailed) notes.push(warnLine(groups.length ? stalePool(pool.receivedAt) : POOL_DOWN));
    else {
      if (isText(pool.message)) notes.push(pool.state === "unavailable" ? warnLine(pool.message) : `<p class="wb-cap">${esc(pool.message)}</p>`);
      if (pool.state === "stale") notes.push(warnLine(stalePool(pool.receivedAt)));
      if (pool.state === "empty") notes.push('<p class="wb-empty">今天还没有涨停的。</p>');
    }
    if (!groups.length) return notes.join("");
    const followed = new Set(themes().map((theme) => theme.name));
    return `${notes.join("")}${groups.map((group) => poolRow(group, followed)).join("")}` +
      '<p class="wb-cap">按涨停家数排，领涨是其中连板最高的一只。分组和领涨都是行情源给的，不是你定的题材和龙头。</p>';
  }
  function chart(leader) {
    if (!MAIN_BOARD.test(leader.symbol)) return '<p class="wb-empty">这只票暂时没有日 K（只支持沪深主板）。</p>';
    const entry = history.get(leader.symbol);
    if (!entry) return `<p class="wb-empty">${historyFailed === leader.symbol ? "日 K 暂时拿不到。" : "正在读取日 K。"}</p>`;
    return `${candles(leader.name, entry.bars)}<p class="wb-cap">近 ${entry.bars.length} 个交易日，${entry.adjustment === "qfq" ? "前复权" : "不复权"}</p>`;
  }
  // The right column follows the selected theme.
  function aside() {
    const theme = selectedTheme();
    if (!theme) return "";
    const leader = selectedLeader(theme);
    const switcher = theme.leaders.length > 1
      ? `<div class="wb-seg" role="group" aria-label="看哪只龙头">${theme.leaders.map((item) =>
        `<button type="button" data-market-page="select" data-theme-id="${esc(theme.id)}" data-symbol="${esc(item.symbol)}" aria-pressed="${item === leader}">${esc(item.name)}</button>`).join("")}</div>` : "";
    const leaderPart = leader
      ? `<h2>${esc(leader.name)} 日 K</h2><p class="wb-cap">${esc(`${theme.name}的龙头${isText(leader.streakText) ? `，${leader.streakText}` : ""}`)}</p>${switcher}${chart(leader)}` : "";
    const breadth = breadthText(theme.breadth);
    const bar = breadth && theme.breadth.total > 0
      ? `<div class="breadth-bar" role="img" aria-label="${esc(breadth)}"><span class="up" style="width: ${share(theme.breadth.up, theme.breadth.total)}%"></span>` +
        `<span class="down" style="width: ${share(theme.breadth.down, theme.breadth.total)}%"></span></div><p class="wb-cap">${esc(breadth)}</p>` : "";
    const followers = [...theme.followers].sort(byChange).map((item) =>
      `<div class="wb-kv"><div>${esc(isText(item.name) ? item.name : item.symbol)}</div><span class="n${tone(item.changePercent) ? ` ${tone(item.changePercent)}` : ""}">${pct(item.changePercent)}</span></div>`).join("");
    return `<aside>${leaderPart}<h2>${esc(theme.name)}里跟着走的</h2>${bar}${followers || '<p class="wb-empty">这个题材的样本暂时没有涨跌数据。</p>'}` +
      `<h2>${esc(theme.name)}的消息</h2><p class="wb-cap">这个题材的消息在第三段接上。</p></aside>`;
  }
  function freshness() {
    const board = state.board;
    const parts = [`行情 ${board ? clock(board.servedAt, true) : "—"}，腾讯`];
    if (isText(board?.sectorDate)) parts.push(`板块 ${board.sectorDate} 日线`);
    if (state.paused) parts.push("已暂停");
    return `<p class="freshness">${esc(parts.join("；"))}<button type="button" data-market-page="refresh">刷新</button>` +
      `<button type="button" data-market-page="pause">${state.paused ? "继续" : "暂停"}</button></p>`;
  }
  function render() {
    return `${notices()}${indexStrip()}<div class="wb-two wide"><section><header><h1>题材和龙头</h1>` +
      `<div class="wb-seg" role="group" aria-label="看哪些题材">${VIEWS.map(([id, label]) =>
        `<button type="button" data-market-page="view" data-view="${id}" aria-pressed="${state.view === id}">${label}</button>`).join("")}</div></header>` +
      `${state.view === "top" ? strongestView() : mineView()}</section>${aside()}</div>${freshness()}` +
      `<details data-market-page-review${state.reviewOpen ? " open" : ""}><summary>按日期回看题材</summary>${coreSectorUI.render()}</details>`;
  }

  // ---- events ----

  document.addEventListener("click", (event) => {
    const el = event.target?.closest?.("[data-market-page]");
    if (!el || el.disabled || !state.active) return;
    const { marketPage: action, view, themeId, symbol, industry } = el.dataset;
    if (action === "view" && VIEWS.some(([id]) => id === view)) {
      state.view = view;
      changed();
      if (view === "top") loadPool();
    }
    if (action === "select") {
      state.theme = themeId ?? state.theme;
      state.symbol = symbol ?? null;
      changed();
      loadHistory(selectedLeader()?.symbol);
    }
    if (action === "refresh") reload();
    if (action === "pause") {
      state.paused = !state.paused;
      if (state.paused) clearTimeout(timer);
      else refresh();
      changed();
    }
    if (action === "follow") follow(industry);
    if (action === "edit-watch") editWatch();
    if (action === "save-watch") saveWatch();
    if (action === "edit-theme") openThemeEditor(themeId);
    if (action === "add-theme") editTheme(null);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.target?.id !== "watch-add" || !state.active) return;
    event.preventDefault();
    saveWatch();
  });
  // <details> toggles do not bubble, so this listens while capturing.
  document.addEventListener("toggle", (event) => {
    if (!event.target?.matches?.("[data-market-page-review]")) return;
    state.reviewOpen = event.target.open;
    coreSectorUI.setActive(state.active && state.reviewOpen);
  }, true);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(timer);
    else if (!state.paused) refresh();
  });
  globalThis.addEventListener?.("offline", () => {
    state.offline = true;
    clearTimeout(timer);
    changed();
  });
  globalThis.addEventListener?.("online", () => {
    state.offline = false;
    changed();
    if (!state.paused) refresh();
  });

  return {
    render,
    getWatch: () => [...state.watch],
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      clearTimeout(timer);
      coreSectorUI.setActive(active && state.reviewOpen);
      if (active) {
        loadWatch();
        refresh();
        return;
      }
      // Leaving: whatever is still out is cancelled, and ignored if it lands.
      boardId++; poolId++; historyId++; watchId++;
      for (const { controller, timeout } of reads) { clearTimeout(timeout); controller.abort(); }
      reads.clear();
      state.loading = false;
      historyLoading = false;
    },
  };
}

import { createAnalysisUI } from "./analysis-ui.js";
import { createCoreSectorUI } from "./core-sector-ui.js";
import { createCycleReviewUI } from "./cycle-review-ui.js";
import { INDICES, DEFAULT_WATCH } from "./market-defaults.js";
const NAMES = {
  sh000001: "上证指数",
  sz399001: "深证成指",
  sz399006: "创业板指",
  sh000300: "沪深300",
};
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const num = (v, digits = 2) =>
  Number.isFinite(v)
    ? v.toLocaleString("en-US", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      })
    : "—";
const pct = (v) => (Number.isFinite(v) ? `${v > 0 ? "+" : ""}${num(v)}%` : "—");
const tone = (v) =>
  !Number.isFinite(v) || v === 0 ? "" : v > 0 ? "positive" : "negative";
const stamp = (v) =>
  v ? new Date(v).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }) : "—";
const compact = (v, unit) =>
  Number.isFinite(v)
    ? `${num(v / (v >= 1e8 ? 1e8 : 1e4))} ${v >= 1e8 ? "亿" : "万"}${unit}`
    : "—";
const validStock = (s) => /^(sh60\d{4}|sz00\d{4})$/.test(s);

// Real quotes are owned here; simulation state never receives these values.
export function createMarketUI({ onChange, toast, openModal, closeModal }) {
  let watch = [...DEFAULT_WATCH];
  try {
    const saved = JSON.parse(localStorage.getItem("lunhui.watch.v1"));
    if (Array.isArray(saved))
      watch = [
        ...new Set(saved.filter((s) => typeof s === "string" && validStock(s))),
      ].slice(0, 16);
  } catch {
    /* Storage is optional. */
  }
  const state = {
    active: false,
    snapshot: null,
    yang: null,
    yangError: false,
    yangExpanded: false,
    history: null,
    selected: INDICES[0],
    loading: false,
    historyLoading: false,
    error: null,
    historyError: null,
    paused: false,
    offline: !navigator.onLine,
  };
  const analysis = createAnalysisUI({
    onChange,
    toast,
    getSymbols: () => [...INDICES, ...watch.slice(0, 4)],
  });
  const coreSectors = createCoreSectorUI({ onChange });
  const cycleReview = createCycleReviewUI({ onChange });
  let timer,
    requestId = 0,
    historyId = 0,
    controller,
    historyController,
    historyFetchedAt = 0;
  const changed = () => {
    if (state.active) onChange();
  };
  const quote = (symbol) =>
    state.snapshot?.quotes.find((q) => q.symbol === symbol);
  const unhealthy = () =>
    state.offline ||
    state.error ||
    ["stale", "unavailable"].includes(state.snapshot?.cache.state);
  const status = () =>
    state.offline
      ? "网络已断开"
      : state.error
        ? "连接异常"
        : state.loading && !state.snapshot
          ? "连接行情中"
          : !state.snapshot
            ? "等待行情"
            : state.snapshot.cache.state === "unavailable"
              ? "行情暂不可用"
              : state.snapshot.cache.state === "stale"
                ? "连接异常 · 旧快照"
                : state.snapshot.session.label;
  const schedule = () => {
    clearTimeout(timer);
    if (state.active && !state.paused && !state.offline && !document.hidden)
      timer = setTimeout(
        refresh,
        state.snapshot?.session.isOpen ? 15000 : 60000,
      );
  };
  async function request(path, signal) {
    const response = await fetch(path, { signal, cache: "no-store" });
    if (!response.ok) throw new Error(`行情服务响应 ${response.status}`);
    return response.json();
  }
  async function refresh() {
    if (state.loading || state.offline) return;
    clearTimeout(timer);
    const id = ++requestId;
    const c = new AbortController();
    controller = c;
    const timeout = setTimeout(() => c.abort(), 12000);
    state.loading = true;
    changed();
    const yangRequest = request("/api/market/yang-quotes", c.signal).then((data) => {
      if (id !== requestId) return;
      if (!Array.isArray(data.members) || !data.breadth || !data.session)
        throw new Error("题材报价响应格式异常");
      state.yang = data;
      state.yangError = false;
    }).catch(() => {
      if (id !== requestId) return;
      state.yang = null;
      state.yangError = true;
    });
    try {
      const data = await request(
        `/api/market/snapshot?symbols=${[...INDICES, ...watch].join(",")}`,
        c.signal,
      );
      if (id !== requestId) return;
      if (!Array.isArray(data.quotes) || !data.cache || !data.session)
        throw new Error("行情响应格式异常");
      state.snapshot = data;
      state.error = null;
    } catch (error) {
      if (id === requestId)
        state.error =
          error.name === "AbortError"
            ? "请求超时，保留上次快照"
            : "无法连接行情服务，保留上次快照";
    } finally {
      await yangRequest;
      clearTimeout(timeout);
      if (id === requestId) {
        state.loading = false;
        changed();
        schedule();
        if (
          state.active &&
          !state.paused &&
          !state.historyLoading &&
          Date.now() - historyFetchedAt > 300000
        )
          loadHistory();
      }
    }
  }
  async function loadHistory(symbol = state.selected) {
    const id = ++historyId;
    historyController?.abort();
    const c = new AbortController();
    historyController = c;
    const timeout = setTimeout(() => c.abort(), 12000);
    if (symbol !== state.selected) state.history = null;
    state.selected = symbol;
    state.historyError = null;
    state.historyLoading = true;
    changed();
    try {
      const data = await request(
        `/api/market/history?symbol=${encodeURIComponent(symbol)}`,
        c.signal,
      );
      if (id !== historyId) return;
      if (!Array.isArray(data.bars)) throw new Error("日 K 响应格式异常");
      state.history = data;
      historyFetchedAt = Date.now();
      if (!data.bars.length) state.historyError = "暂无可用日 K 数据";
    } catch {
      if (id === historyId)
        state.historyError = "日 K 读取失败，可点击刷新重试";
    } finally {
      clearTimeout(timeout);
      if (id === historyId) {
        state.historyLoading = false;
        changed();
      }
    }
  }
  function quality(q) {
    if (unhealthy() && q?.last != null)
      return '<span class="badge amber">旧快照</span>';
    if (state.paused && q?.last != null)
      return '<span class="badge gray">已暂停 · 快照</span>';
    return `<span class="badge ${["current", "close"].includes(q?.quality) ? "green" : "amber"}">${esc(q?.qualityLabel || "待获取")}</span>`;
  }
  function chart() {
    const q = quote(state.selected),
      bars = state.history?.bars || [],
      last = bars.at(-1);
    let plot = `<div class="market-chart-empty">${state.historyLoading ? "正在获取真实日 K…" : esc(state.historyError || "暂无日 K 数据")}</div>`;
    if (bars.length) {
      const narrow = matchMedia("(max-width: 760px)").matches;
      const w = narrow ? 380 : 780,
        h = narrow ? 200 : 225,
        left = narrow ? 50 : 65,
        right = w - 20,
        top = 16,
        bottom = h - 30;
      const min = Math.min(...bars.map((b) => b.low)),
        max = Math.max(...bars.map((b) => b.high));
      const span = Math.max(max - min, max * 0.005, 0.01),
        lo = min - span * 0.08,
        hi = max + span * 0.08;
      const x = (i) => left + ((right - left) * (i + 0.5)) / bars.length;
      const y = (price) => top + ((hi - price) / (hi - lo)) * (bottom - top);
      const bw = Math.min(9, ((right - left) / bars.length) * 0.62);
      plot = `<svg class="market-candles" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(q?.name || NAMES[state.selected] || state.selected)}最近${bars.length}个交易日日K，${esc(bars[0].date)}至${esc(last.date)}"><title>真实日 K；红涨绿跌；开高低收及成交量来自腾讯</title>${[
        0, 1, 2, 3,
      ]
        .map((i) => {
          const value = lo + ((hi - lo) * i) / 3,
            yy = y(value);
          return `<line x1="${left}" x2="${right}" y1="${yy}" y2="${yy}" stroke="#e8eeea" stroke-dasharray="3 4"/><text x="${left - 10}" y="${yy + 4}" text-anchor="end">${num(value)}</text>`;
        })
        .join("")}${bars
        .map((b, i) => {
          const color = b.close >= b.open ? "#c76a58" : "#247c65";
          return `<g><title>${esc(b.date)} 开${b.open} 高${b.high} 低${b.low} 收${b.close} 量${num(b.volumeShares, 0)}股</title><line x1="${x(i)}" x2="${x(i)}" y1="${y(b.high)}" y2="${y(b.low)}" stroke="${color}"/><rect x="${x(i) - bw / 2}" y="${Math.min(y(b.open), y(b.close))}" width="${bw}" height="${Math.max(1, Math.abs(y(b.open) - y(b.close)))}" fill="${color}"/></g>`;
        })
        .join(
          "",
        )}${[0, Math.floor((bars.length - 1) / 2), bars.length - 1].map((i, j) => `<text x="${j === 0 ? left : j === 2 ? right : x(i)}" y="${h - 6}" text-anchor="${j === 0 ? "start" : j === 2 ? "end" : "middle"}">${esc(bars[i].date)}</text>`).join("")}</svg>`;
    }
    return `<section class="panel market-chart-panel"><div class="panel-header"><div><h2 class="panel-title">价格走势 <span class="badge gray">日 K · 最近 60 个交易日</span></h2><p class="panel-kicker">${esc(q?.name || NAMES[state.selected] || state.selected)} · ${state.selected.toUpperCase()} · ${INDICES.includes(state.selected) ? "指数点位" : state.history?.adjustment === "qfq" ? "前复权价格（元）" : "不复权价格（元）"}</p></div><button class="text-button" data-market="history-refresh" ${state.historyLoading ? "disabled" : ""}>刷新日 K ↻</button></div><div class="market-chart-head"><strong class="number ${tone(q?.changePercent)}">${num(q?.last)}</strong><span class="${tone(q?.changePercent)}">${pct(q?.changePercent)}</span>${quality(q)}<span class="market-chart-tip">红涨 · 绿跌</span></div>${plot}<div class="market-chart-foot"><span>日 K 截至 ${esc(last?.date || "—")} · 获取于 ${stamp(state.history?.receivedAt)}</span><span>${state.historyError ? esc(state.historyError) : state.history?.cache?.state === "stale" ? "日 K 更新失败 · 显示缓存" : "悬停 K 线查看 OHLC"}</span></div></section>`;
  }
  function indices() {
    return `<div class="metrics market-metrics">${INDICES.map((symbol) => {
      const q = quote(symbol);
      return `<button class="metric market-index ${state.selected === symbol ? "selected" : ""}" data-market="select" data-symbol="${symbol}" aria-pressed="${state.selected === symbol}"><span class="metric-label">${NAMES[symbol]}<span class="stock-code">${symbol.toUpperCase()}</span></span><span class="metric-value number ${tone(q?.changePercent)}">${num(q?.last)}</span><span class="market-index-bottom"><span class="${tone(q?.changePercent)}">${pct(q?.changePercent)} <small>${Number.isFinite(q?.change) ? `${q.change > 0 ? "+" : ""}${num(q.change)}` : "—"}</small></span>${quality(q)}</span></button>`;
    }).join("")}</div>`;
  }
  function yangPanel() {
    const data = state.offline ? null : state.yang;
    const breadth = data?.breadth;
    const core = data?.members.find((stock) => stock.symbol === data.coreSymbol);
    const badge = state.offline ? "离线" : state.paused ? "已暂停" : data?.session.label || "等待报价";
    const sourceTime = data?.quotedAt ? `最近有效报价 ${stamp(data.quotedAt)}（北京时间）` : "等待有效报价";
    const rows = state.yangExpanded && data ? `
      <div class="core-table-scroll" id="yang-quote-members"><table class="core-followers-table">
        <thead><tr><th>样本</th><th>最新价（元）</th><th>涨跌幅</th><th>报价时间（北京）</th><th>状态</th></tr></thead>
        <tbody>${data.members.map((stock) => `<tr>
          <td><strong>${esc(stock.name)}</strong><small>${esc(stock.symbol.slice(2))}</small></td>
          <td class="number">${num(stock.last)}</td>
          <td class="number ${tone(stock.changePercent)}">${pct(stock.changePercent)}</td>
          <td>${stamp(stock.quotedAt)}</td><td>${esc(stock.qualityLabel)}</td>
        </tr>`).join("")}</tbody>
      </table></div>` : "";
    const summary = breadth ? `<div class="market-chart-head">
      <span>${esc(core?.name)}（元）</span><strong class="number">${num(core?.last)}</strong>
      <span class="${tone(core?.changePercent)}">${pct(core?.changePercent)}</span>
      <span>样本等权均幅 <b class="${tone(breadth.averageChangePercent)}">${pct(breadth.averageChangePercent)}</b></span>
      <span>${breadth.valid ? `${breadth.up} 涨 · ${breadth.down} 跌 · ${breadth.flat} 平` : "涨跌分布待更新"}</span>
      <span class="market-chart-tip">同日有效 ${breadth.valid}/${breadth.total} · 含核心股</span>
    </div>` : "";
    const note = state.offline ? "网络已断开" : state.yangError || data?.error ? "最新报价获取失败" : sourceTime;
    return `<section class="panel core-sector-panel"><div class="core-sector-header">
      <div><h2 class="panel-title">羊字辈最新报价 <span class="badge gray">${esc(badge)}</span></h2>
      <p>${esc(note)} · 独立于下方日线观察日期</p></div>
      ${data ? `<button class="btn" data-market="yang-members" aria-expanded="${state.yangExpanded}">${state.yangExpanded ? "收起" : "展开"} ${breadth.total} 只样本</button>` : ""}
    </div>${summary}${rows}</section>`;
  }
  function watchlist() {
    return `<section class="panel market-watch"><div class="panel-header"><div><h2 class="panel-title">自选行情 <span class="badge gray">${watch.length} / 16</span></h2><p class="panel-kicker">默认标的用于展示行情接入，可自行增删</p></div><button class="btn" data-market="add" ${watch.length >= 16 ? "disabled" : ""}>＋ 添加自选</button></div><div class="table-scroll"><table class="data-table market-table"><thead><tr><th>证券</th><th>最新价（元）</th><th>涨跌幅</th><th>成交额</th><th>报价时间 / 状态</th><th>操作</th></tr></thead><tbody>${
      watch
        .map((symbol) => {
          const q = quote(symbol);
          return `<tr><td><button class="market-stock" data-market="select" data-symbol="${symbol}"><strong>${esc(q?.name || symbol.toUpperCase())}</strong><span>${symbol.toUpperCase()}${state.selected === symbol ? " · 查看中" : ""}</span></button></td><td class="mono ${tone(q?.changePercent)}">${num(q?.last)}</td><td class="mono ${tone(q?.changePercent)}">${pct(q?.changePercent)}</td><td class="mono">${compact(q?.amountCny, "元")}</td><td><div class="market-quote-time">${stamp(q?.quotedAt)}</div>${quality(q)}</td><td><div class="row"><button class="text-button" data-market="detail" data-symbol="${symbol}">详情</button><button class="icon-button" data-market="remove" data-symbol="${symbol}" aria-label="移除${esc(q?.name || symbol)}">×</button></div></td></tr>`;
        })
        .join("") ||
      '<tr><td colspan="6"><div class="empty-state"><h3>从一只熟悉的股票开始</h3><p>添加沪深主板代码，跟踪原始行情。</p></div></td></tr>'
    }</tbody></table></div><div class="table-footer">报价为公开数据快照，可能存在延迟；自选清单保存在本机浏览器。</div></section>`;
  }
  function sourcePanel() {
    const data = state.snapshot,
      quoteTimes = (data?.quotes || [])
        .map((q) => q.quotedAt)
        .filter(Boolean)
        .sort();
    return `<section class="panel market-source"><div class="panel-header"><h2 class="panel-title">行情连接</h2><span class="badge ${unhealthy() ? "amber" : "green"}">${unhealthy() ? "需关注" : "只读"}</span></div><div class="panel-body"><div class="market-source-logo"><span>Q</span><div><strong>腾讯公开行情</strong><p>沪深指数 / 主板股票</p></div></div><dl class="market-facts"><div><dt>交易状态</dt><dd>${esc(status())}</dd></div><div><dt>最近报价</dt><dd>${stamp(quoteTimes.at(-1))}</dd></div><div><dt>服务器获取</dt><dd>${stamp(data?.receivedAt)}</dd></div><div><dt>下个交易日</dt><dd>${esc(data?.session.nextTradingDate || "—")}</dd></div><div><dt>刷新频率</dt><dd>${state.paused ? "已暂停" : document.hidden ? "后台已暂停" : data?.session.isOpen ? "15 秒" : "60 秒"}</dd></div><div><dt>缓存状态</dt><dd>${{ fresh: "刚从上游获取", cached: "短期缓存", stale: "旧缓存 · 更新失败", unavailable: "无可用数据" }[data?.cache.state] || "等待连接"}</dd></div></dl>${state.error || data?.error ? `<p class="market-warning">${esc(state.error || data.error)}</p>` : ""}${(data?.warnings || []).length ? `<p class="market-warning">${data.warnings.map(esc).join("；")}</p>` : ""}<p class="market-small">时间均为北京时间。收盘快照与盘中更新分开标识；来源异常时保留旧值并显式标记。</p></div></section>${analysis.sourcePanel()}`;
  }
  function render(full = false) {
    return `<div class="context-banner ${unhealthy() ? "retreat" : ""}" role="status"><span class="market-status-dot ${unhealthy() ? "warning" : ""}"></span><div><strong>${esc(status())}</strong>　${state.offline ? "网络恢复后自动重连，当前数值仅为旧快照。" : state.snapshot?.session.isOpen ? "按固定间隔获取公开报价，请以每只证券的报价时间为准。" : state.snapshot ? `最近交易日 ${esc(state.snapshot.session.expectedQuoteDate || "未知")}，当前展示最近可用报价。` : "正在连接真实行情源…"}</div><span class="banner-meta">${state.paused ? "自动刷新已暂停" : "Asia / Shanghai"}</span></div>${indices()}${yangPanel()}${cycleReview.render()}${coreSectors.render()}<div class="market-layout"><div class="market-main">${full ? watchlist() + chart() + analysis.render() : chart() + analysis.render() + watchlist()}</div><aside class="market-side">${sourcePanel()}</aside></div>`;
  }
  function persist() {
    try {
      localStorage.setItem("lunhui.watch.v1", JSON.stringify(watch));
    } catch {
      toast("浏览器存储不可用，自选仅保留在当前页面");
    }
  }
  function addDialog() {
    openModal(
      "添加自选股票",
      `<p>输入沪深主板股票代码，例如 600519、000001。行情接入不代表策略推荐。</p><label class="market-input-label" for="market-symbol">股票代码</label><input id="market-symbol" class="market-symbol-input" placeholder="600519 / sh600519" maxlength="8" autocomplete="off"/><p id="market-add-error" class="market-warning" role="alert"></p>`,
      `<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-market="save">添加自选</button>`,
    );
    document.querySelector("#market-symbol").focus();
  }
  function detail(symbol) {
    const q = quote(symbol);
    openModal(
      `${q?.name || symbol.toUpperCase()} · 原始报价`,
      `<div class="row"><span class="badge gray">详情快照</span><span class="muted">${symbol.toUpperCase()} · 腾讯</span></div><p class="market-small" style="border:0;padding-top:12px">查看时状态：${esc(unhealthy() ? "旧快照" : state.paused ? "暂停刷新" : q?.qualityLabel || "待获取")} · 此弹窗不自动更新</p><dl class="market-facts market-detail-facts">${[
        ["最新价", num(q?.last)],
        ["涨跌幅", pct(q?.changePercent)],
        ["昨收", num(q?.previousClose)],
        ["今开", num(q?.open)],
        ["最高", num(q?.high)],
        ["最低", num(q?.low)],
        ["成交量", `${num(q?.volumeShares, 0)} 股`],
        ["成交额", `${num(q?.amountCny)} 元`],
        ["报价时间", stamp(q?.quotedAt)],
        ["服务器获取", stamp(state.snapshot?.receivedAt)],
      ]
        .map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`)
        .join(
          "",
        )}</dl><p class="market-small">价格单位为元。成交量已从手换算为股，成交额已从万元换算为元。此处仅展示报价，没有生成交易信号或委托。</p>`,
    );
  }
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-market]");
    if (!el || el.disabled) return;
    const { market: action, symbol } = el.dataset;
    if (action === "yang-members") {
      state.yangExpanded = !state.yangExpanded;
      changed();
    }
    if (action === "refresh") {
      refresh();
      coreSectors.refresh();
      if (!state.historyLoading) loadHistory();
    }
    if (action === "history-refresh") loadHistory();
    if (action === "select") loadHistory(symbol);
    if (action === "pause") {
      state.paused = !state.paused;
      if (state.paused) clearTimeout(timer);
      else refresh();
      changed();
    }
    if (action === "detail") detail(symbol);
    if (action === "add") addDialog();
    if (action === "remove") {
      watch = watch.filter((s) => s !== symbol);
      persist();
      if (state.selected === symbol) loadHistory(INDICES[0]);
      state.snapshot &&
        (state.snapshot.quotes = state.snapshot.quotes.filter(
          (q) => q.symbol !== symbol,
        ));
      changed();
      refresh();
      toast("已从本机自选清单移除");
    }
    if (action === "save") {
      let input = document
        .querySelector("#market-symbol")
        .value.trim()
        .toLowerCase();
      if (/^\d{6}$/.test(input))
        input = (input.startsWith("6") ? "sh" : "sz") + input;
      const error = !validStock(input)
        ? "请输入沪深主板代码：沪市 60 开头，深市 00 开头。"
        : watch.includes(input)
          ? "这只股票已在自选清单中。"
          : watch.length >= 16
            ? "最多添加 16 只自选股票。"
            : null;
      if (error) {
        document.querySelector("#market-add-error").textContent = error;
        return;
      }
      watch.push(input);
      persist();
      closeModal();
      changed();
      // Abort an older universe request so a just-added symbol appears immediately.
      requestId++;
      controller?.abort();
      state.loading = false;
      refresh();
      toast("已添加自选，正在获取报价");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.id === "market-symbol") {
      e.preventDefault();
      document.querySelector('[data-market="save"]').click();
    }
  });
  window.addEventListener("offline", () => {
    state.offline = true;
    clearTimeout(timer);
    changed();
  });
  window.addEventListener("online", () => {
    state.offline = false;
    changed();
    if (state.active && !state.paused) refresh();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(timer);
    else if (state.active && !state.paused) refresh();
  });
  return {
    render,
    get count() {
      return watch.length;
    },
    get status() {
      return status();
    },
    actions: () =>
      `<div class="heading-actions"><button class="btn" data-market="pause">${state.paused ? "▷ 恢复刷新" : "Ⅱ 暂停刷新"}</button><button class="btn" data-market="refresh" ${state.loading || state.offline ? "disabled" : ""}>${state.loading ? "正在刷新…" : "↻ 刷新行情"}</button>${analysis.actions()}</div>`,
    subtitle: () =>
      `腾讯公开报价 · ${esc(state.snapshot?.session.date || "北京时间")} · ${esc(analysis.subtitle())}`,
    footer: () => `腾讯公开行情 · ${state.paused ? "自动刷新暂停" : status()}`,
    addDialog,
    detail,
    analysisStatus: analysis.statusLabel,
    analysisRuntime: analysis.runtimeMarkup,
    setActive(active) {
      state.active = active;
      analysis.setActive(active);
      coreSectors.setActive(active);
      cycleReview.setActive(active);
      clearTimeout(timer);
      if (active) {
        refresh();
        if (!state.history && !state.historyLoading) loadHistory();
      }
    },
  };
}

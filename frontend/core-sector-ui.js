const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const list = (value) => Array.isArray(value) ? value : [];
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const number = (value, digits = 2) => finite(value) ? value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }) : "—";
function percent(value, unit = "%", digits = 2) {
  if (!finite(value)) return "—";
  // Ratios of decimal closing prices can land just below a half-cent boundary.
  const normalized = Number(value.toFixed(12));
  return `${normalized > 0 ? "+" : ""}${number(normalized, digits)}${unit}`;
}
const tone = (value) => finite(value) && value !== 0 ? value > 0 ? "positive" : "negative" : "";
const sourceLabel = (value) => ({ eastmoney: "东方财富", tencent: "腾讯" })[value] || value || "待获取";
const COLORS = ["#247c65", "#c38347", "#5978aa"];
const stamp = (value) => {
  const date = new Date(value ?? "");
  return Number.isFinite(date.getTime()) ? date.toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }) : "—";
};
const safeUrl = (value) => {
  try { const url = new URL(value); return url.protocol === "https:" ? esc(url.href) : null; } catch { return null; }
};
const validBars = (series) => list(series?.bars).filter((bar) => /^\d{4}-\d{2}-\d{2}$/.test(bar.date) && finite(bar.close) && bar.close > 0).sort((a, b) => a.date.localeCompare(b.date));

function sparkline(series) {
  const bars = validBars(series).slice(-20);
  if (bars.length < 2) return '<div class="core-spark-empty">日线待获取</div>';
  const values = bars.map((bar) => bar.close);
  const low = Math.min(...values), high = Math.max(...values), spread = Math.max(high - low, high * 0.002);
  const points = values.map((value, i) => `${(i / (values.length - 1) * 112 + 2).toFixed(2)},${(33 - (value - low) / spread * 28).toFixed(2)}`).join(" ");
  const color = values.at(-1) >= values[0] ? "#c76a58" : "#247c65";
  return `<svg viewBox="0 0 116 38" role="img" aria-label="${esc(series.name)}近${bars.length}个有数据交易日走势"><title>${esc(bars[0].date)} 至 ${esc(bars.at(-1).date)}</title><polyline points="${points}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

// This is an observation panel. It never invokes the analysis model or changes its universe.
export function createCoreSectorUI({ onChange }) {
  const state = { active: false, data: null, loading: false, error: null, date: "", group: null, sort: "changePercent", direction: -1 };
  let controller, requestId = 0, fetchedAt = 0;
  const changed = () => { if (state.active) onChange(); };
  const groups = () => list(state.data?.groups);
  const selected = () => groups().find((group) => group.id === state.group) || groups()[0];
  const quality = (item) => item?.status === "stale" ? "旧数据" : item?.status === "missing" || !finite(item?.close) ? "数据缺失" : "收盘";

  async function refresh() {
    if (!state.active) return;
    const id = ++requestId;
    controller?.abort();
    const current = new AbortController();
    controller = current;
    const timeout = setTimeout(() => current.abort(), 35000);
    state.loading = true;
    state.error = null;
    changed();
    try {
      const query = state.date ? `?date=${encodeURIComponent(state.date)}` : "";
      const response = await fetch(`/api/market/core-sectors${query}`, { signal: current.signal, cache: "no-store" });
      if (!response.ok) {
        let message;
        if (response.status === 400) {
          try { const body = await response.json(); message = typeof body?.error?.message === "string" ? body.error.message.slice(0, 200) : null; } catch { /* Use a safe local error. */ }
        }
        throw Object.assign(new Error(`服务响应 ${response.status}`), { userMessage: message });
      }
      const data = await response.json();
      if (id !== requestId || !state.active) return;
      if (!data || !Array.isArray(data.groups) || !/^\d{4}-\d{2}-\d{2}$/.test(data.date)) throw new Error("板块响应格式异常");
      state.data = data;
      if (!data.groups.some((group) => group.id === state.group)) state.group = data.groups[0]?.id ?? null;
      fetchedAt = Date.now();
    } catch (error) {
      if (id === requestId && state.active) state.error = error.userMessage || (error.name === "AbortError" ? "板块行情读取超时，请刷新重试。" : "板块行情暂不可用，请刷新重试。");
    } finally {
      clearTimeout(timeout);
      if (id === requestId) { state.loading = false; changed(); }
    }
  }

  function coreCards() {
    const cores = groups().flatMap((group) =>
      list(group.cores).map((stock) => ({ ...stock, group: group.id, groupName: group.name })));
    return `<div class="core-stock-grid">${cores.map((stock) => `<button class="core-stock-card ${stock.group === selected()?.id ? "selected" : ""}" data-core-sector="group" data-group="${esc(stock.group)}" aria-pressed="${stock.group === selected()?.id}"><div class="core-stock-top"><span class="core-stock-name">${esc(stock.name)} <small>${esc(stock.symbol.slice(2))}</small></span><span class="core-role">${esc(stock.role || "关注核心")}</span></div><div class="core-stock-body"><div><strong class="number ${tone(stock.changePercent)}">${percent(stock.changePercent)}</strong><span class="core-stock-close">${number(stock.close)} 元</span></div><div class="core-spark">${sparkline(stock)}</div></div><div class="core-stock-foot"><span>${esc(stock.groupName || "板块待获取")}</span><span>${esc(stock.asOfDate || "—")} · ${quality(stock)}</span></div></button>`).join("")}</div>`;
  }

  function comparison(group) {
    const allSeries = group.index ? [group.index, ...list(group.cores)] : list(group.cores);
    const targetDate = state.data?.date;
    const series = allSeries.filter((item) => item.status !== "missing" && validBars(item).length > 1 && validBars(item).some((bar) => bar.date === targetDate));
    // Do not fabricate an index comparison when the index lacks the selected day.
    if (group.index && series[0] !== group.index) return '<div class="core-chart-empty">所选日期的板块指数缺失，暂不绘制对比线。</div>';
    if (!series.length) return '<div class="core-chart-empty">所选日期的核心股日线不足，暂不能绘制走势。</div>';
    const maps = series.map((item) => new Map(validBars(item).filter((bar) => bar.date <= targetDate).map((bar) => [bar.date, bar.close])));
    const trend = group.index ? [] : list(group.sampleTrend);
    const withSample = trend.length >= 2 && trend.at(-1).date === targetDate &&
      trend.every((point) => finite(point.changePercent) && maps.every((map) => map.has(point.date)));
    const dates = withSample ? trend.map((point) => point.date)
      : [...maps[0].keys()].filter((date) => maps.every((map) => map.has(date))).slice(-20);
    if (dates.length < 2) return '<div class="core-chart-empty">共同交易日不足，暂不能比较区间走势。</div>';
    const lines = series.map((item, i) => ({
      name: item.name || item.symbol,
      color: COLORS[(i + (group.index ? 0 : 1)) % COLORS.length],
      values: dates.map((date) => (maps[i].get(date) / maps[i].get(dates[0]) - 1) * 100),
    }));
    if (withSample) lines.unshift({
      name: `${group.sampleBreadth.total} 股期初等额样本（含核心股）`,
      color: COLORS[0], values: trend.map((point) => point.changePercent),
    });
    const chartLabel = group.index ? "板块指数与核心股" : withSample ? "样本与核心股" : "核心股";
    let caption = `近 ${dates.length} 个共同交易日 · 起点收盘归零`;
    if (withSample) caption += " · 样本按期初等额持有，区间内仓位随股价变动";
    else if (!group.index) caption += " · 全部成员的连续共同日线不足，仅展示可用核心股";
    if (series.length < allSeries.length) caption += " · 缺目标日日线的核心未参与对比";
    const values = lines.flatMap((line) => line.values);
    const min = Math.min(0, ...values), max = Math.max(0, ...values), spread = Math.max(max - min, 2);
    const lo = min - spread * 0.12, hi = max + spread * 0.12;
    const left = 47, right = 650, top = 12, bottom = 148;
    const x = (i) => left + i / (dates.length - 1) * (right - left);
    const y = (value) => bottom - (value - lo) / (hi - lo) * (bottom - top);
    const grid = [0, 1, 2].map((i) => { const value = lo + (hi - lo) * i / 2; return `<line x1="${left}" x2="${right}" y1="${y(value)}" y2="${y(value)}" stroke="#e7ece8" stroke-dasharray="3 4"/><text x="${left - 8}" y="${y(value) + 3}" text-anchor="end">${percent(value, "%", 1)}</text>`; }).join("");
    return `<div class="core-chart-legend">${lines.map((line) => `<span><i style="background:${line.color}"></i>${esc(line.name)} <b class="${tone(line.values.at(-1))}">${percent(line.values.at(-1))}</b></span>`).join("")}</div><svg class="core-comparison-chart" viewBox="0 0 670 176" role="img" aria-label="${chartLabel}共同交易日的累计涨跌幅"><title>以 ${esc(dates[0])} 收盘为零起点，仅使用共同交易日。</title>${grid}<line x1="${left}" x2="${right}" y1="${y(0)}" y2="${y(0)}" stroke="#b9c9bf"/>${lines.map((line) => `<polyline fill="none" stroke="${line.color}" stroke-width="2" stroke-linejoin="round" points="${line.values.map((value, i) => `${x(i).toFixed(2)},${y(value).toFixed(2)}`).join(" ")}"/>`).join("")}<text x="${left}" y="171">${dates[0]}</text><text x="${right}" y="171" text-anchor="end">${dates.at(-1)}</text></svg><p class="core-chart-caption">${caption}</p>`;
  }

  function sectorSummary(group) {
    const index = group?.index, breadth = group?.breadth;
    const stats = [["上涨", breadth?.up, "positive"], ["下跌", breadth?.down, "negative"], ["平盘", breadth?.flat, ""]];
    const sourceUrl = safeUrl(index?.sourceUrl);
    let heading;
    if (index) {
      heading = `<div class="core-index-heading"><div><span class="core-eyebrow">板块指数</span><h3>${esc(index.name)}</h3></div><span class="badge ${index.status === "ok" ? "green" : "amber"}">${quality(index)}</span></div>
        <div class="core-index-price"><strong class="number">${number(index.close)}</strong><span class="number ${tone(index.changePercent)}">${percent(index.changePercent)}</span></div>
        <p class="core-index-date">${esc(index.symbol)} · ${esc(index.asOfDate || "—")}</p>`;
    } else {
      const sample = group.sampleBreadth;
      heading = `<div class="core-index-heading"><div><span class="core-eyebrow">自定义观察组</span><h3>样本当日等权涨跌幅</h3></div></div>
        <div class="core-index-price"><strong class="number ${tone(sample?.averageChangePercent)}">${percent(sample?.averageChangePercent)}</strong></div>
        <p class="core-index-date">含核心股 · 有效 ${number(sample?.valid, 0)} / ${number(sample?.total, 0)} 只</p>`;
    }
    return `<div class="core-index-summary">${heading}
      <div class="core-breadth-heading">其余观察样本 <span>剔除核心股</span></div>
      <div class="core-breadth">${stats.map(([label, value, className]) => `<div><strong class="${className}">${number(value, 0)}</strong><span>${label}</span></div>`).join("")}</div>
      <div class="core-breadth-average"><span>样本均涨跌</span><b class="${tone(breadth?.averageChangePercent)}">${percent(breadth?.averageChangePercent)}</b></div>
      <p class="core-coverage">有效 ${number(breadth?.valid, 0)} / ${number(breadth?.total, 0)} 只${sourceUrl ? ` · <a href="${sourceUrl}" target="_blank" rel="noopener noreferrer">指数来源 ↗</a>` : ""}</p></div>`;
  }

  function followers(group) {
    const cores = new Set(list(group?.cores).map((stock) => stock.symbol));
    const stocks = list(group?.followers).filter((stock) => !cores.has(stock.symbol));
    const sort = state.sort;
    stocks.sort((a, b) => {
      const av = a[sort], bv = b[sort];
      if (!finite(av)) return finite(bv) ? 1 : String(a.symbol).localeCompare(String(b.symbol));
      if (!finite(bv)) return -1;
      return (av - bv) * state.direction || String(a.symbol).localeCompare(String(b.symbol));
    });
    const sortHeader = (key, text) => `<button data-core-sector="sort" data-sort="${key}">${text} ${sort === key ? state.direction === -1 ? "↓" : "↑" : "↕"}</button>`;
    return `<div class="core-followers"><div class="core-followers-heading"><h3>${group.index ? "板块其余个股" : "其余观察成员"}</h3><span>${stocks.length} 只 · 点击表头排序</span></div><div class="core-table-scroll"><table class="core-followers-table"><thead><tr><th>证券</th><th>${sortHeader("close", "收盘价")}</th><th>${sortHeader("changePercent", "当日涨跌")}</th>${group.index ? `<th>${sortHeader("relativePercent", "相对指数")}</th>` : ""}<th>近 20 日日线</th><th>行情日期 / 状态</th></tr></thead><tbody>${stocks.length ? stocks.map((stock) => `<tr><td><strong>${esc(stock.name)}</strong><small>${esc(stock.symbol?.slice(2))}</small></td><td class="number">${number(stock.close)}</td><td class="number ${tone(stock.changePercent)}">${percent(stock.changePercent)}</td>${group.index ? `<td class="number ${tone(stock.relativePercent)}">${percent(stock.relativePercent, " pp")}</td>` : ""}<td class="core-table-spark">${sparkline(stock)}</td><td><span>${esc(stock.asOfDate || "—")}</span><small>${esc(stock.error || quality(stock))}</small></td></tr>`).join("") : `<tr><td colspan="${group.index ? 6 : 5}" class="core-table-empty">${state.loading ? "正在读取其他观察个股…" : "暂无可用观察样本"}</td></tr>`}</tbody></table></div></div>`;
  }

  function groupDetails(group) {
    const adjustments = [...new Set([...list(group.cores), ...list(group.followers)]
      .map((stock) => stock.adjustment === "qfq" ? "前复权" : stock.adjustment === "none" ? "不复权" : "口径待核验"))];
    const sources = list(group.sources).map((source) => {
      const url = safeUrl(source?.url);
      return url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${esc(source.label)} ↗</a>` : "";
    }).filter(Boolean);
    const indexNote = group.index ? ` · 指数：${esc(sourceLabel(group.index.source))} · 相对指数为当日涨跌幅之差` : "";
    return `${coreCards()}
      <div class="core-sector-tabs" role="group" aria-label="选择观察板块">${groups().map((item) => `<button data-core-sector="group" data-group="${esc(item.id)}" class="${item.id === group.id ? "active" : ""}" aria-pressed="${item.id === group.id}">${esc(item.name)}<span>${list(item.cores).map((stock) => esc(stock.name)).join(" / ")}</span></button>`).join("")}</div>
      <div class="core-sector-workspace">${sectorSummary(group)}<div class="core-comparison"><div class="core-comparison-heading"><h3>${group.index ? "核心与板块走势" : "核心股与样本走势"}</h3><span>起点收盘归零</span></div>${comparison(group)}</div></div>
      ${followers(group)}
      <div class="core-sector-source">
        <p>${esc(group.description)}</p><p>${esc(group.universeNote)}</p>
        ${sources.length ? `<p>分组依据 · ${sources.join(" · ")}</p>` : ""}
        ${state.data.priceNote ? `<p>${esc(state.data.priceNote)}</p>` : ""}
        <div><span>个股：腾讯日线 · ${adjustments.join(" / ") || "前复权优先"}${indexNote}</span><span>获取于 ${stamp(state.data.receivedAt)}（北京）</span></div>
        ${list(state.data.warnings).length ? `<details><summary>数据说明（${state.data.warnings.length}）</summary><ul>${state.data.warnings.map((warning) => `<li>${esc(warning)}</li>`).join("")}</ul></details>` : ""}
      </div>`;
  }

  function render() {
    const group = selected();
    const dateValue = state.date || state.data?.date || "";
    const stale = Boolean(state.error && state.data);
    const partial = ["stale", "unavailable"].includes(state.data?.cache?.state);
    const mismatch = state.date && state.data && state.date !== state.data.date;
    return `<section class="panel core-sector-panel" id="core-sector-panel" aria-busy="${state.loading}">
      <div class="core-sector-header"><div><h2 class="panel-title">核心股与板块运行</h2></div>
        <div class="core-sector-controls"><label for="core-sector-date">观察日期<input id="core-sector-date" type="date" value="${esc(dateValue)}" data-core-sector-date max="${esc(state.data?.defaultDate || "")}"/></label>
          <button class="btn" data-core-sector="latest">最近收盘</button><button class="btn core-refresh" data-core-sector="refresh" ${state.loading ? "disabled" : ""} aria-label="刷新核心与板块行情">${state.loading ? "读取中…" : "↻ 刷新"}</button></div></div>
      <div class="core-date-note">${state.data ? `当前展示 ${esc(state.data.date)} 收盘数据` : state.loading ? "正在读取收盘行情…" : "暂无收盘行情"} · 北京时间${stale ? ' <span class="core-stale"> · 更新失败，保留上次数据</span>' : partial ? ' <span class="core-stale"> · 部分数据缺失或未更新，见各项状态</span>' : ""}</div>
      ${state.error ? `<p class="core-notice" role="alert">${esc(state.error)}${mismatch ? ` 当前仍显示 ${esc(state.data.date)}，尚未切换至所选日期。` : ""}</p>` : mismatch ? `<p class="core-notice">正在读取 ${esc(state.date)}，下方暂为 ${esc(state.data.date)} 的数据。</p>` : ""}
      ${group ? groupDetails(group) : ""}</section>`;
  }

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-core-sector]");
    if (!target || target.disabled || !state.active) return;
    const action = target.dataset.coreSector;
    if (action === "group") {
      state.group = target.dataset.group;
      if (!selected()?.index && state.sort === "relativePercent") {
        state.sort = "changePercent";
        state.direction = -1;
      }
      changed();
    }
    if (action === "sort" && ["close", "changePercent", "relativePercent"].includes(target.dataset.sort)) {
      state.direction = state.sort === target.dataset.sort ? -state.direction : -1;
      state.sort = target.dataset.sort;
      changed();
    }
    if (action === "latest") { state.date = ""; refresh(); }
    if (action === "refresh") refresh();
  });
  document.addEventListener("change", (event) => {
    if (!event.target.matches?.("[data-core-sector-date]") || !state.active) return;
    const value = event.target.value;
    if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
    state.date = value;
    refresh();
  });
  return {
    render,
    refresh,
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      if (!active) { requestId++; controller?.abort(); state.loading = false; }
      else if (!state.data || Date.now() - fetchedAt > 300000) refresh();
    },
  };
}

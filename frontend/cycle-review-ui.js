import { CYCLE_REVIEWS } from "./cycle-review-data.js";

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const pct = (value) => `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
const tone = (value) => value > 0 ? "positive" : value < 0 ? "negative" : "";
const ARCHIVE_VIEWS = [
  { id: "relationship", label: "东方海洋晋级" },
  { id: "cycle", label: "周期定位" },
  { id: "leaders", label: "核心角色" },
];

const CURRENT_VIEWS = [
  { id: "leaders", label: "核心角色" },
  { id: "cycle", label: "周期定位" },
];

const reviews = CYCLE_REVIEWS.map((record) => ({
  ...record,
  views: record.relationship ? ARCHIVE_VIEWS : CURRENT_VIEWS,
  sourcesById: new Map(record.sources.map((source, i) => [source.id, { ...source, index: i + 1 }])),
}));

// A dated research note from the reviewed discussion, independent of live quotes
// and model reports. Refreshing market data must not re-date this conclusion.
export function createCycleReviewUI({ onChange }) {
  let active = false;
  let review = reviews[0];
  let view = review.views[0].id;
  const expanded = new Set();
  const sourceLink = (id, numbered = true) => {
    const source = review.sourcesById.get(id);
    if (!source) return "";
    let url;
    try { url = new URL(source.url); } catch { return ""; }
    if (url.protocol !== "https:") return "";
    return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer" title="${esc(source.title)}"${numbered ? ` aria-label="来源 ${source.index}：${esc(source.title)}"` : ""}>${numbered ? `[${source.index}]` : esc(source.title) + " ↗"}</a>`;
  };
  const refs = (ids = []) => `<span class="cycle-review-refs">${ids.map((id) => sourceLink(id)).join(" ")}</span>`;
  const bullets = (items) => `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;

  function relationship() {
    const item = review.relationship;
    return `<div class="cycle-review-verdict"><span class="cycle-review-label">研究判断 · 东方海洋 002086</span><h3>${esc(item.title)}</h3><p>${esc(item.summary)}</p></div>
      <div class="cycle-review-checks">${item.checks.map((check, index) => `<article class="cycle-review-check ${check.status === "pending" ? "pending" : ""}"><div class="cycle-review-check-top"><span class="cycle-review-step">0${index + 1}</span><span class="cycle-review-status">${esc(check.label)}</span></div><h4>${esc(check.title)}</h4><p>${esc(check.detail)} ${refs(check.sourceIds)}</p></article>`).join("")}</div>
      <div class="cycle-review-evidence"><div class="cycle-review-section-title"><h4>五个交易日，观察独立性</h4><span>收盘价 / 当日涨跌 · 2026年</span></div><div class="cycle-review-table-scroll" role="region" aria-label="东方海洋与海洋王逐日行情对比，可横向滚动" tabindex="0"><table class="cycle-review-table"><caption class="sr-only">2026年11月2日至6日，两只股票的收盘表现</caption><thead><tr><th scope="col">日期</th><th scope="col">东方海洋</th><th scope="col">涨跌幅</th><th scope="col">海洋王</th><th scope="col">涨跌幅</th><th scope="col">阶段事实</th></tr></thead><tbody>${item.days.map((day) => `<tr><th scope="row"><time datetime="${esc(day.date)}">${esc(day.date.slice(5).replace("-", "/"))}</time></th><td class="number">${day.orientalClose.toFixed(2)}</td><td class="number ${tone(day.orientalChange)}">${pct(day.orientalChange)}</td><td class="number">${day.kingClose.toFixed(2)}</td><td class="number ${tone(day.kingChange)}">${pct(day.kingChange)}</td><td>${esc(day.event)}</td></tr>`).join("")}</tbody></table></div><p class="cycle-review-caption">价格单位：元。表内为逐日行情事实；相对强弱不等于资金转移的因果证明。 ${refs(item.sourceIds)}</p></div>
      <div class="cycle-review-next"><article><span class="cycle-review-label">确认条件 · 下一次分歧</span><h4>从独立走势，走向持续带动</h4>${bullets(item.confirmation)}</article><article class="cycle-review-counter"><span class="cycle-review-label">反证与降级条件</span><h4>什么情况下暂不确认</h4>${bullets(item.invalidation)}</article></div>
      <details class="cycle-review-details" data-cycle-review-detail="relationship"${expanded.has("relationship") ? " open" : ""}><summary>与海洋王的关系及判断边界</summary><p>${esc(item.origin)}</p>${bullets(item.boundaries)}</details>`;
  }

  function cycle() {
    const item = review.cycle;
    return `<div class="cycle-review-verdict"><span class="cycle-review-label">市场周期 · 研究判断</span><h3>${esc(item.title)}</h3><p>${esc(item.summary)}</p></div><div class="cycle-review-metrics">${item.metrics.map((metric) => `<article><span>${esc(metric.label)}</span><strong class="number">${esc(metric.value)}</strong><p>${esc(metric.detail)}</p></article>`).join("")}</div><div class="cycle-review-reading"><h4>如何读这个阶段</h4><p>${esc(item.caveat)}</p><p class="cycle-review-caption">市场事实来源 ${refs(item.sourceIds)}</p></div>`;
  }

  function leaders() {
    const title = review.relationship ? "按周期角色观察核心" : review.cycle.title;
    const summary = review.relationship ? "按历史高度、连板情绪、趋势容量与接力表现观察核心。" : review.cycle.summary;
    return `<div class="cycle-review-verdict"><span class="cycle-review-label">核心角色 · 收盘研判</span><h3>${esc(title)}</h3><p>${esc(summary)} ${review.relationship ? "" : refs(review.cycle.sourceIds)}</p></div><div class="cycle-review-leaders">${review.leaders.map((leader) => `<article><div class="cycle-review-leader-name"><h4>${esc(leader.name)}</h4><span class="number">${esc(leader.symbol.replace(/^(sh|sz)/, ""))}</span><span class="cycle-review-role">${esc(leader.role)}</span></div><strong>${esc(leader.status)}</strong><p>${esc(leader.note)} ${refs(leader.sourceIds)}</p></article>`).join("")}</div>`;
  }

  function render() {
    let ids;
    if (view === "leaders") {
      const summarySources = review.relationship ? [] : review.cycle.sourceIds;
      ids = [...summarySources, ...review.leaders.flatMap((item) => item.sourceIds)];
    } else if (view === "cycle") {
      ids = review.cycle.sourceIds;
    } else {
      ids = [...review.relationship.sourceIds, ...review.relationship.checks.flatMap((item) => item.sourceIds)];
    }
    const cited = [...new Set(ids)];
    const options = reviews.map((item) => `<option value="${esc(item.date)}"${item === review ? " selected" : ""}>${esc(item.date)} 收盘</option>`).join("");
    const tabs = review.views.map((item) => `<button type="button" data-cycle-review-view="${item.id}" aria-pressed="${view === item.id}" aria-controls="cycle-review-content" class="${view === item.id ? "active" : ""}">${item.label}</button>`).join("");
    return `<section class="panel cycle-review-panel" id="cycle-review-panel" aria-labelledby="cycle-review-title">
      <header class="cycle-review-header"><div><h2 id="cycle-review-title" class="panel-title">周期与龙头研判</h2><p>北京时间收盘复盘 · 复盘日期与下方板块观察日期独立${review.confidence ? ` · 研判信心${esc(review.confidence)}` : ""}</p></div>
        <div class="core-sector-controls"><label>复盘日期<select class="btn" data-cycle-review-date>${options}</select></label></div>
      </header>
      <nav class="cycle-review-tabs" aria-label="研究视图">${tabs}</nav>
      <div id="cycle-review-content" class="cycle-review-content">${view === "cycle" ? cycle() : view === "leaders" ? leaders() : relationship()}</div>
      <footer class="cycle-review-footer"><details data-cycle-review-detail="sources-${view}"${expanded.has(`sources-${view}`) ? " open" : ""}>
        <summary>查看本页来源与核验依据 <span>${cited.length} 项</span></summary>
        <ol>${cited.map((id) => `<li value="${review.sourcesById.get(id).index}">${sourceLink(id, false)}</li>`).join("")}</ol>
      </details></footer></section>`;
  }

  document.addEventListener("change", (event) => {
    if (!active || !event.target.matches("[data-cycle-review-date]")) return;
    const selected = reviews.find((item) => item.date === event.target.value);
    if (!selected || selected === review) return;
    review = selected;
    view = review.views[0].id;
    expanded.clear();
    onChange();
    document.querySelector("[data-cycle-review-date]")?.focus({ preventScroll: true });
  });
  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-cycle-review-view]");
    if (!active || !target || !review.views.some((item) => item.id === target.dataset.cycleReviewView)) return;
    view = target.dataset.cycleReviewView;
    onChange();
    document.querySelector(`[data-cycle-review-view="${view}"]`)?.focus({ preventScroll: true });
  });
  document.addEventListener("toggle", (event) => {
    const key = event.target.dataset?.cycleReviewDetail;
    if (!active || !key || !event.target.isConnected) return;
    if (event.target.open) expanded.add(key);
    else expanded.delete(key);
  }, true);
  return { render, setActive(value) { active = value; } };
}

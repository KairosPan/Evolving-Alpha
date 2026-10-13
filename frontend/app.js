import {
  scenarios,
  playbooks,
  initialPositions,
  initialOrders,
} from "./data.js";
import { createMarketUI } from "./market-ui.js";

const icons = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  radar:
    '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="m12 12 6-6"/><circle cx="12" cy="12" r="1"/>',
  plan: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V2m6 2V2M9 9h6M9 13h6m-6 4h3"/>',
  wallet:
    '<path d="M20 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h15V8H5a3 3 0 0 1 0-5"/><path d="M20 12h-5v5h5m-3-2.5h.1"/>',
  book: '<path d="M12 5c-3-2-6-2-10-1v15c4-1 7-1 10 1 3-2 6-2 10-1V4c-4-1-7-1-10 1Zm0 0v15"/>',
  shield:
    '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z"/><path d="m8 12 3 3 5-6"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  sparkles:
    '<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3ZM20 2v4m-2-2h4"/>',
  play: '<path d="m8 4 12 8-12 8V4Z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v.1"/>',
  trend: '<path d="m3 17 6-6 4 4 8-10M15 5h6v6"/>',
  arrowUp: '<path d="m7 14 5-5 5 5"/>',
  arrowDown: '<path d="m7 10 5 5 5-5"/>',
  leaf: '<path d="M20 3C9 2 3 7 4 14c1 7 14 9 16-11ZM5 19 16 8"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  minus: '<path d="M5 12h14"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 1 1 5 2c-1 1-2 1-2 3m0 3v.1"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5"/>',
  edit: '<path d="m15 4 5 5M4 20l5-1L21 7l-5-5L4 14v6Z"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V6a4 4 0 0 1 8 0v4m-4 4v3"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8l10-5Zm-9 10 9 5 9-5M3 18l9 5 9-5"/>',
  code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-14-2 22"/>',
  reset: '<path d="M3 11a9 9 0 1 1 2 7M3 4v7h7"/>',
};
const icon = (name, cls = "") =>
  `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${icons[name] || icons.grid}</svg>`;
const escape = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (x) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        x
      ],
  );
const money = (n, decimal = 0) =>
  Number(n).toLocaleString("en-US", {
    minimumFractionDigits: decimal,
    maximumFractionDigits: decimal,
  });
const signed = (n) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
const navs = [
  { id: "overview", label: "交易工作台", icon: "grid" },
  { id: "watchlist", label: "观察清单", icon: "radar" },
  { id: "plans", label: "交易计划", icon: "plan" },
  { id: "portfolio", label: "持仓与订单", icon: "wallet" },
  { id: "review", label: "研究与复盘", icon: "book" },
  { id: "risk", label: "风险控制", icon: "shield" },
];
const allowedRoutes = new Set(navs.map((n) => n.id));
const fromHash = () =>
  allowedRoutes.has(location.hash.slice(1))
    ? location.hash.slice(1)
    : "overview";
const state = {
  page: fromHash(),
  mode: ["overview", "watchlist"].includes(fromHash()) ? "live" : "demo",
  scenario: "repair",
  filter: "all",
  query: "",
  chartRange: "intraday",
  paused: false,
  running: false,
  mobileOpen: false,
  steps: 0,
  runToken: 0,
  selected: null,
  orders: structuredClone(initialOrders),
  proposals: [],
  extraEvents: [],
  audit: [],
  enabled: { S01: true, S02: true },
  note: "主线分歧后，优先观察核心与题材的共同修复。\n确认窗口未完成时保持观察；退潮期停止新增风险。",
  planRevision: 1,
  limits: { gross: 30, symbol: 10, theme: 20, order: 2.5, loss: 1 },
};
const app = document.querySelector("#app");
const detailDialog = document.querySelector("#detail-dialog");
const modal = document.querySelector("#modal");
const market = createMarketUI({
  onChange: () => render(),
  toast,
  openModal,
  closeModal,
});
let toastTimer;
const s = () => scenarios[state.scenario];
const time = () => {
  const [h, m, sec] = s().time.split(":").map(Number);
  return `${String(h + Math.floor((m + state.steps) / 60)).padStart(2, "0")}:${String((m + state.steps) % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
};
const candidates = () =>
  s().candidates.map((c) => ({
    ...c,
    state:
      state.enabled[c.strategy] || c.state === "blocked" ? c.state : "watch",
    signal:
      state.enabled[c.strategy] || c.state === "blocked"
        ? c.signal
        : "策略已暂停 · 保留观察",
  }));
const positions = () =>
  initialPositions.map((p) => ({
    ...p,
    ...Object.fromEntries(
      ["price", "change"].map((k) => [
        k,
        s().candidates.find((c) => c.symbol === p.symbol)?.[k] ?? p[k],
      ]),
    ),
  }));
function account() {
  const ps = positions();
  const cost = initialPositions.reduce((n, p) => n + p.cost * p.quantity, 0);
  const cash = 500000 - cost;
  const holdings = ps.reduce((n, p) => n + p.price * p.quantity, 0);
  const reserved = state.orders
    .filter((o) => ["partial", "pending"].includes(o.status))
    .reduce((n, o) => n + (o.quantity - o.filled) * o.price, 0);
  const total = cash + holdings;
  const dayOpenTotal = cash + 1000 * 31.02 + 300 * 20.3;
  return {
    cash,
    holdings,
    reserved,
    total,
    dayOpenTotal,
    dayPnl: total - dayOpenTotal,
    dayLossPercent: Math.max(0, ((dayOpenTotal - total) / dayOpenTotal) * 100),
    free: cash - reserved,
    pnl: holdings - cost,
    exposure: (holdings / total) * 100,
    gross: ((holdings + reserved) / total) * 100,
  };
}
function toast(text) {
  const el = document.querySelector("#toast");
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3400);
}
function record(text) {
  state.audit.unshift({ time: time(), text });
}
function spark(values, color = "#94b286") {
  const lo = Math.min(...values) - 4;
  const hi = Math.max(...values) + 4;
  const points = values
    .map(
      (v, i) =>
        `${(i * 78) / (values.length - 1)},${32 - ((v - lo) / (hi - lo)) * 26}`,
    )
    .join(" ");
  return `<svg class="spark" viewBox="0 0 78 36" aria-hidden="true"><path d="M0 34H78" fill="none" stroke="#eff3eb"/><polyline points="${points}" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
function badge(c) {
  if (state.proposals.some((p) => p.id === c.id))
    return '<span class="badge green">提案已记录</span>';
  return c.state === "ready"
    ? '<span class="badge green"><span class="dot"></span>条件齐备</span>'
    : c.state === "blocked"
      ? '<span class="badge gray">禁止新增</span>'
      : '<span class="badge amber">继续观察</span>';
}
function render() {
  const page = navs.find((n) => n.id === state.page);
  app.innerHTML = `
  <div class="mobile-backdrop ${state.mobileOpen ? "open" : ""}" data-action="close-menu"></div>
  <aside class="sidebar ${state.mobileOpen ? "open" : ""}" aria-label="主导航"><button class="icon-button mobile-close" data-action="close-menu" aria-label="关闭导航">${icon("close")}</button>
    <a class="brand" href="#overview" aria-label="轮回 首页"><img class="brand-mark" src="/favicon.svg" alt=""/><div><div class="brand-name">轮回</div><div class="brand-sub">LUNHUI INTELLIGENCE</div></div></a>
    <button class="workspace-switch" data-action="about"><span class="workspace-icon">${icon("layers")}</span><span>个人研究空间</span>${icon("down")}</button>
    <div class="nav-label">工作空间</div>
    <nav>${navs.map((n, i) => `${i === 4 ? '<div class="nav-group-spacer"></div><div class="nav-label">研究与管理</div>' : ""}<a class="nav-link ${state.page === n.id ? "active" : ""}" href="#${n.id}" ${state.page === n.id ? 'aria-current="page"' : ""}>${icon(n.icon)}<span>${n.label}</span>${n.id === "watchlist" ? `<span class="nav-count">${state.mode === "live" ? market.count : candidates().length}</span>` : ""}</a>`).join("")}</nav>
    <div class="sidebar-bottom"><div class="principle">${icon("leaf")}没有模式内的机会，<br/>等待也是一种交易。</div>
    <button class="agent-mini" data-action="runtime"><div class="mini-heading">${icon("sparkles")}DeepSeek Harness</div><p>研究 · 反证 · 决策编排</p><div class="row" style="margin-top:9px;font-size:9px;color:#8a9b78"><span class="dot"></span>${escape(market.analysisStatus())}${icon("chevron")}</div></button>
    <div class="profile"><div class="avatar">LP</div><div><div class="profile-name">Lunhui Research</div><p>个人工作空间</p></div>${icon("down")}</div></div>
  </aside>
  <div class="app-body"><header class="topbar"><div class="row"><button class="icon-button mobile-menu" data-action="menu" aria-label="打开导航">${icon("menu")}</button><div class="breadcrumb">工作空间 ${icon("chevron")}<span>${page.label}</span></div></div><div class="top-actions"><button class="search-trigger" data-action="search" aria-label="${state.mode === "live" ? "添加自选股票" : "搜索候选或页面"}">${icon("search")}<span>${state.mode === "live" ? "添加自选股票" : "搜索候选或页面"}</span><kbd class="key">⌘ K</kbd></button><span class="top-divider"></span><div class="segmented data-mode" aria-label="数据模式"><button data-mode="live" class="${state.mode === "live" ? "active" : ""}" aria-pressed="${state.mode === "live"}">真实行情</button><button data-mode="demo" class="${state.mode === "demo" ? "active" : ""}" aria-pressed="${state.mode === "demo"}">模拟研究</button></div><button class="icon-button notification" data-action="notifications" aria-label="${state.mode === "live" ? "查看行情连接说明" : "查看模拟事件"}">${icon("bell")}</button></div></header>
  <main id="main" class="main" tabindex="-1"><div class="page-heading"><div><div class="title-row"><h1>${state.mode === "live" ? (state.page === "watchlist" ? "自选行情" : "行情工作台") : page.label}</h1><span class="badge gray">${state.page === "overview" ? "MARKET OVERVIEW" : { watchlist: "WATCHLIST", plans: "PLAYBOOKS", portfolio: "PORTFOLIO", review: "RESEARCH", risk: "RISK CENTER" }[state.page]}</span></div><p class="subtitle">${subtitle()}</p></div>${headingActions()}</div>
  ${state.mode === "demo" ? '<div class="demo-mode-note">模拟研究模式 · 以下情景、证券、账户与策略事件均为合成数据。</div>' : ""}${renderPage()}<footer class="footer"><div class="footer-left"><span><span class="dot"></span> ${state.mode === "live" ? escape(market.footer()) : "合成演示数据 · 未使用真实行情"}</span><span>交易时区 Asia/Shanghai</span></div><span>LUNHUI / MARKET WORKSPACE 0.3</span></footer></main></div>`;
}
function subtitle() {
  if (state.mode === "live") return market.subtitle();
  return {
    overview: `${s().date.replaceAll("-", " / ")}　星期三　·　合成盘中快照 ${time()}`,
    watchlist: "跟踪有证据的机会，保留每一个反对理由。",
    plans: "先写下预期，再让市场给出答案。",
    portfolio: "意图、委托与成交，各自有清晰的状态。",
    review: "从判断到结果，让每一次决策留下依据。",
    risk: "独立约束先于模型判断，风险始终有边界。",
  }[state.page];
}
function headingActions() {
  if (state.mode === "live") return market.actions();
  return `<div class="heading-actions"><div class="select-wrap"><label for="scenario" class="sr-only" hidden>演示情景</label><select id="scenario" class="scenario-select" aria-label="切换演示情景">${Object.values(
    scenarios,
  )
    .map(
      (sc) =>
        `<option value="${sc.id}" ${sc.id === state.scenario ? "selected" : ""}>${sc.label}情景</option>`,
    )
    .join(
      "",
    )}</select>${icon("down")}</div>${state.page === "overview" ? `<button class="btn" data-action="pause">${icon(state.paused ? "play" : "pause")}${state.paused ? "恢复观察" : "暂停观察"}</button><button class="btn primary" data-action="run" ${state.paused || state.running ? "disabled" : ""}>${icon("sparkles")}${state.running ? "演示进行中" : "运行一轮模拟"}</button>` : state.page === "review" ? `<button class="btn primary" data-action="export">${icon("download")}导出复盘</button>` : state.page === "plans" ? `<button class="btn primary" data-action="edit-plan">${icon("edit")}编辑预期</button>` : state.page === "risk" ? `<button class="btn primary" data-action="edit-risk">${icon("shield")}模拟限额</button>` : `<button class="btn" data-action="reset">${icon("reset")}重置演示</button>`}</div>`;
}
function renderPage() {
  if (state.mode === "live") return market.render(state.page === "watchlist");
  return {
    overview: overview,
    watchlist: watchlist,
    plans: plans,
    portfolio: portfolio,
    review: review,
    risk: risk,
  }[state.page]();
}
function banner() {
  const defensive = s().id === "retreat";
  return `<div class="context-banner ${defensive ? "retreat" : ""}">${icon(state.paused ? "pause" : defensive ? "shield" : "sparkles")}<div><strong>${state.paused ? "观察已暂停" : s().summary}</strong>　${state.paused ? "你仍可查看证据与持仓，模拟事件将停止推进。" : defensive ? "全部候选暂停新增，继续管理已有持仓。" : "优先关注计划内的机会，等待市场与题材共同确认。"}</div><span class="banner-meta">${icon("clock")}快照 ${time()}</span></div>`;
}
function metrics() {
  return `<div class="metrics">${s()
    .metrics.map(
      (m, i) =>
        `<div class="metric"><div class="metric-label">${m.label}${icon("info")}</div><div class="metric-main"><div><div class="metric-value number">${m.value}</div><div class="metric-change ${m.trend === "up" ? "positive" : "negative"}">${icon(m.trend === "up" ? "arrowUp" : "arrowDown")} ${m.change}<span class="muted">较上一快照</span></div></div>${spark(m.spark, i === 2 ? "#9bbfa9" : "#abbc91")}</div><div class="metric-note">${m.note.replaceAll("模拟", "")}</div></div>`,
    )
    .join("")}</div>`;
}
function chart() {
  let values = [...s().chart];
  if (state.chartRange === "five")
    values = values.map((v, i) =>
      Math.max(10, Math.min(92, v + Math.sin(i * 0.65) * 8)),
    );
  const w = 600,
    h = 160,
    left = 37,
    right = 580,
    top = 12,
    bottom = 144;
  const coords = values.map((v, i) => [
    left + (i * (right - left)) / (values.length - 1),
    bottom - (v / 100) * (bottom - top),
  ]);
  const path = coords
    .map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`)
    .join(" ");
  const last = coords.at(-1);
  const latest = values.at(-1).toFixed(0);
  const color = s().id === "retreat" ? "#b29870" : "#719b76";
  return `<section class="panel"><div class="panel-header"><div class="panel-title">市场情绪 <span class="badge green">${s().phaseEn}</span></div><div class="segmented" aria-label="图表时间范围"><button data-range="intraday" class="${state.chartRange === "intraday" ? "active" : ""}" aria-pressed="${state.chartRange === "intraday"}">盘中</button><button data-range="five" class="${state.chartRange === "five" ? "active" : ""}" aria-pressed="${state.chartRange === "five"}">近 5 日</button></div></div><div class="chart-top"><div class="phase-line"><strong>${s().id === "repair" ? "修复期" : s().id === "retreat" ? "退潮期" : "启动期"}</strong><span class="subtle" style="font-size:10px">${s().id === "repair" ? "分歧之后，等待共识" : s().id === "retreat" ? "风险优先，保留耐心" : "新方向正在获得响应"}</span></div><div class="chart-legend"><span><i class="legend-line"></i>情绪温度</span><span><i class="legend-line dashed"></i>中性区间</span></div></div><svg class="main-chart" viewBox="0 0 610 181" preserveAspectRatio="none" role="img" aria-label="${state.chartRange === "intraday" ? "盘中" : "近五日"}合成情绪温度，最新 ${latest}，当前${s().phase}"><defs><linearGradient id="area-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity=".16"/><stop offset="100%" stop-color="${color}" stop-opacity=".01"/></linearGradient></defs>${[
    0, 25, 50, 75, 100,
  ]
    .map((v) => {
      const y = bottom - (v / 100) * (bottom - top);
      return `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="${v === 50 ? "#cbd4c7" : "#eef2eb"}" stroke-dasharray="${v === 50 ? "4 4" : "2 5"}"/><text x="23" y="${y + 3}" font-size="8" fill="#a4afa0" text-anchor="end">${v}</text>`;
    })
    .join(
      "",
    )}<path d="${path} L${right},${bottom} L${left},${bottom} Z" fill="url(#area-fill)"/><path d="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>${state.chartRange === "intraday" ? `<line x1="190" y1="28" x2="190" y2="${bottom}" stroke="#cbd7bf" stroke-dasharray="3 4"/><rect x="146" y="12" width="88" height="21" rx="4" fill="#f5f8ef"/><text x="190" y="26" text-anchor="middle" font-size="8" fill="#9cab8e">${s().id === "retreat" ? "负反馈开始扩散" : "分歧事件 · 已登记"}</text>` : ""}<circle cx="${last[0]}" cy="${last[1]}" r="5" fill="white" stroke="${color}" stroke-width="2"/><rect x="${last[0] - 16}" y="${last[1] - 29}" width="32" height="20" rx="4" fill="${color}"/><text x="${last[0]}" y="${last[1] - 15}" text-anchor="middle" font-size="9" fill="white">${latest}</text>${(state.chartRange === "intraday" ? ["09:30", "09:45", "10:00", "10:15", "10:32"] : ["09/24", "09/25", "09/28", "09/29", "09/30"]).map((label, i) => `<text x="${left + (i * (right - left)) / 4}" y="170" text-anchor="middle" font-size="8" fill="#a5afa0">${label}</text>`).join("")}</svg><div class="chart-caption"><span>综合广度、强势组合与负反馈构建的演示曲线</span><span>合成序列 · 非行情回放</span></div><div class="cycle-steps">${["混沌", "启动", "上升", "退潮", "修复"].map((t, i) => `<div class="cycle-step ${i === { repair: 4, retreat: 3, newcycle: 1 }[s().id] ? "active" : ""}">${t}</div>`).join("")}</div></section>`;
}
function themes() {
  return `<section class="panel"><div class="panel-header"><div><h2 class="panel-title">主线与题材</h2><p class="panel-kicker">关注资金共识如何形成与瓦解</p></div><button class="text-button" data-action="themes">查看观察清单${icon("chevron")}</button></div><div class="theme-list">${s()
    .themes.map(
      (t, i) =>
        `<div class="theme-row"><div class="theme-rank mono">0${i + 1}</div><div><div class="theme-name">${t.name}<span>${t.stage}</span></div><div class="theme-bar"><span style="width:${t.strength}%"></span></div><div class="theme-note">${t.leaders.join(" · ")}</div></div><div class="theme-right number ${t.change >= 0 ? "positive" : "negative"}">${signed(t.change)}<small>强度 ${t.strength} / 100</small></div></div>`,
    )
    .join("")}</div></section>`;
}
function candidateSection(full = false) {
  const filtered = candidates().filter(
    (c) =>
      (state.filter === "all" || c.state === state.filter) &&
      (!state.query ||
        `${c.name} ${c.symbol} ${c.theme} ${c.strategy}`
          .toLowerCase()
          .includes(state.query.toLowerCase())),
  );
  return `<section class="panel"><div class="panel-header candidate-header"><div class="row"><h2 class="panel-title">${full ? "候选观察清单" : "计划内的机会"}</h2><span class="badge gray">${candidates().length} 个候选</span></div><button class="text-button" data-action="${full ? "plans" : "watchlist"}">${full ? "查看策略" : "全部候选"}${icon("chevron")}</button></div><div class="tab-bar" role="group" aria-label="候选状态筛选">${[
    ["all", "全部"],
    ["ready", "条件齐备"],
    ["watch", "继续观察"],
    ["blocked", "禁止新增"],
  ]
    .map(
      ([value, label]) =>
        `<button data-filter="${value}" class="${state.filter === value ? "active" : ""}" aria-pressed="${state.filter === value}">${label}<small>${value === "all" ? candidates().length : candidates().filter((c) => c.state === value).length}</small></button>`,
    )
    .join(
      "",
    )}</div><div id="candidate-rows">${candidateTable(filtered)}</div><div class="table-footer">${icon("shield")}所有候选为合成示例。研究结论通过条件检查后，仍需独立风控裁决。</div></section>`;
}
function candidateTable(cs) {
  if (!cs.length)
    return `<div class="empty-state">${icon("radar")}<h3>当前没有匹配的候选</h3><p>等待新的证据，或调整筛选条件。</p><button class="text-button" style="margin:12px auto 0" data-action="clear-filters">清除筛选 ${icon("reset")}</button></div>`;
  return `<div class="table-scroll"><table class="data-table candidate-table"><thead><tr><th>候选 / 代码</th><th>最新价 / 涨跌</th><th>题材方向</th><th>策略</th><th>当前判断</th><th></th></tr></thead><tbody>${cs.map((c) => `<tr><td><div class="stock-cell"><span class="stock-initial">${c.name.replace("模拟", "")[0]}</span><div><div class="stock-name">${c.name}</div><div class="stock-code mono">${c.symbol}</div></div></div></td><td><span class="number">${c.price.toFixed(2)}</span><div class="stock-code number ${c.change >= 0 ? "positive" : "negative"}">${signed(c.change)}</div></td><td class="subtle" style="font-size:10px">${c.theme}</td><td><span class="tag-code mono">${c.strategy}</span></td><td>${badge(c)}<div class="signal-note">${c.signal.split(" · ").at(-1)}</div></td><td><button class="stock-detail" data-detail="${c.id}" aria-label="查看${c.name}决策依据">查看${icon("chevron")}</button></td></tr>`).join("")}</tbody></table></div>`;
}
function agentPanel() {
  const events = [...s().events, ...state.extraEvents].slice(-3);
  return `<section class="panel agent-panel"><div class="agent-head"><div class="agent-orb">${icon("sparkles")}</div><div><h3>Agent 观察室</h3><p>DSH 研究流程 · 交互演示</p></div><div class="agent-status">${state.running ? '<div class="run-progress"><span></span><span></span><span></span></div>' : `<span class="status-label"><span class="dot"></span>${state.paused ? "已暂停" : "观察中"}</span>`}</div></div><div class="agent-thesis"><strong>${s().summary}</strong><br/>${s().id === "retreat" ? "局部的反弹不能覆盖全市场的负反馈。先管理风险，再等待下一次机会。" : s().id === "newcycle" ? "独立催化获得跨个股响应。保持对新方向的观察，不提前宣布新周期。" : "题材开始修复，但不是所有个股都完成确认。关注核心，也保留反证。"}</div><div class="timeline">${events.map((e) => `<div class="timeline-item"><div class="timeline-node"></div><div class="timeline-title">${e.title}<time>${e.time.slice(0, 5)}</time></div><div class="timeline-detail">${e.detail.replace("；此处没有真实委托或 dsh 调用。", "。")}</div><div class="timeline-role">${e.role}</div></div>`).join("")}</div><div class="agent-footer"><span>证据 → 反证 → 条件检查</span><button class="text-button" data-action="runtime" style="font-size:9px">查看流程${icon("chevron")}</button></div></section>`;
}
function accountPanel() {
  const a = account();
  return `<section class="panel account-panel"><div class="panel-header"><h2 class="panel-title">模拟账户</h2><span class="badge gray">PAPER</span></div><div class="panel-body"><div class="eyebrow">TOTAL ASSETS</div><div class="account-value number"><small>¥</small>${money(a.total, 2)}</div><div class="account-pnl"><span class="muted">持仓浮动</span><span class="${a.pnl >= 0 ? "positive" : "negative"}">${a.pnl >= 0 ? "+" : ""}${money(a.pnl, 2)} <span class="muted">CNY</span></span></div><div class="allocation"><span style="width:${a.exposure}%"></span><span style="width:${(a.reserved / a.total) * 100}%"></span></div><div class="allocation-labels"><span>持仓 ${a.exposure.toFixed(1)}%</span><span>总暴露上限 ${state.limits.gross}%</span></div><div class="account-info"><div><p>可用资金</p><strong class="number">¥ ${money(a.free)}</strong></div><div><p>在途预占</p><strong class="number">¥ ${money(a.reserved)}</strong></div></div><div class="risk-line">${icon("shield")}含在途订单的暴露 ${a.gross.toFixed(1)}% · ${a.gross > state.limits.gross ? "超过模拟限额" : "限额内"}</div></div></section>`;
}
function overview() {
  return `${banner()}${metrics()}<div class="content-grid"><div class="primary-column">${chart()}${candidateSection()}${themes()}</div><aside class="secondary-column">${agentPanel()}${accountPanel()}</aside></div>`;
}
function watchlist() {
  return `${banner()}<div class="page-tools"><label class="input-search">${icon("search")}<input id="candidate-search" type="search" placeholder="搜索名称、代码或题材…" aria-label="搜索观察清单" value="${escape(state.query)}"/></label><span class="muted" style="font-size:10px">快照 ${time()} · 计划 v${state.planRevision}</span></div>${candidateSection(true)}`;
}
function plans() {
  return `<div class="context-banner">${icon("lock")}<div><strong>先冻结预期，再观察结果。</strong>　修改会创建新的演示版本，不覆盖过去的判断。</div><span class="banner-meta">PLAN v${state.planRevision} · 合成计划</span></div><div class="plan-grid">${playbooks
    .slice(0, 2)
    .map(
      (p) =>
        `<section class="panel plan-card"><div class="between"><div class="plan-code mono">PLAYBOOK / ${p.id}</div><span class="badge ${state.enabled[p.id] ? "green" : "gray"}">${state.enabled[p.id] ? "模拟启用" : "已暂停"}</span></div><h2>${p.name}</h2><p>${p.tagline}。${p.description.replace("模拟研究可用。", "")}</p><ul class="condition-list">${p.conditions.map((c) => `<li>${icon("check")}${c}</li>`).join("")}</ul><div class="plan-actions"><button class="text-button" data-playbook="${p.id}">退出与失效条件${icon("chevron")}</button><div class="row"><span class="muted" style="font-size:10px">模拟启用</span><button class="switch" role="switch" aria-label="启用${p.name}" aria-checked="${state.enabled[p.id]}" data-toggle="${p.id}"></button></div></div></section>`,
    )
    .join(
      "",
    )}</div><section class="panel plan-note"><div class="plan-note-header"><div><h3>我的盘前预期</h3><span class="eyebrow">FROZEN EXPECTATION / v${state.planRevision}</span></div><button class="btn" data-action="edit-plan">${icon("edit")}编辑预期</button></div><blockquote>${escape(state.note)}</blockquote></section><section class="panel section-gap"><div class="panel-header"><h2 class="panel-title">研究中的策略</h2><span class="badge gray">尚未启用</span></div><div class="panel-body">${playbooks
    .slice(2)
    .map(
      (p) =>
        `<div class="policy-row"><div><h3>${p.name} <span class="tag-code">${p.id}</span></h3><p>${p.description}</p></div>${icon("lock")}</div>`,
    )
    .join("")}</div></section>`;
}
function portfolio() {
  const a = account();
  return `<div class="large-stats"><div class="panel large-stat"><h3>模拟总资产</h3><strong class="number">¥ ${money(a.total)}</strong><p>初始资产 ¥ 500,000 · 合成持仓</p></div><div class="panel large-stat"><h3>持仓浮动</h3><strong class="number ${a.pnl >= 0 ? "positive" : "negative"}">${a.pnl >= 0 ? "+" : ""}${money(a.pnl)}</strong><p>基于当前情景价格计算，不含费用</p></div><div class="panel large-stat"><h3>当前持仓 / 在途订单</h3><strong class="number">${positions().length} <span class="muted" style="font-size:18px">/ ${state.orders.filter((o) => ["partial", "pending"].includes(o.status)).length}</span></strong><p>预占资金 ¥ ${money(a.reserved)}</p></div></div><section class="panel"><div class="panel-header candidate-header"><h2 class="panel-title">当前持仓</h2><span class="badge gray">T+1 约束</span></div><div class="table-scroll"><table class="data-table"><thead><tr><th>标的</th><th>持有 / 可卖</th><th>当日买入</th><th>成本 / 现价</th><th>浮动盈亏</th><th>管理状态</th></tr></thead><tbody>${positions()
    .map(
      (p) =>
        `<tr><td><div class="stock-name">${p.name}</div><div class="stock-code">${p.symbol}</div></td><td class="mono">${p.quantity} / <span class="green">${p.sellable}</span></td><td class="subtle">${p.quantity - p.sellable} 股</td><td class="mono">${p.cost.toFixed(2)} / ${p.price.toFixed(2)}</td><td class="number ${p.price >= p.cost ? "positive" : "negative"}">${p.price >= p.cost ? "+" : ""}${money((p.price - p.cost) * p.quantity, 2)}</td><td><button class="text-button" style="margin-left:auto" data-position="${p.id}">${p.sellable === 0 ? "当日持仓锁定" : s().id === "retreat" ? "评估退出条件" : "查看管理计划"}${icon("chevron")}</button></td></tr>`,
    )
    .join(
      "",
    )}</tbody></table></div><div class="table-footer">${icon("info")}可卖数量单独记录。退出意图不代表已成交，演示不执行卖出。</div></section><section class="panel section-gap"><div class="panel-header candidate-header"><h2 class="panel-title">模拟订单</h2><span class="muted" style="font-size:10px">预置状态样本 · 非真实委托</span></div><div class="table-scroll"><table class="data-table"><thead><tr><th>订单 / 标的</th><th>委托数量</th><th>已成交</th><th>限价</th><th>状态</th><th>操作</th></tr></thead><tbody>${state.orders.map((o) => `<tr><td><div class="stock-name">${o.name}</div><div class="stock-code">${o.id} · ${o.time}</div></td><td class="mono">${o.quantity}</td><td class="mono">${o.filled}</td><td class="mono">${o.price.toFixed(2)}</td><td><span class="badge ${o.status === "canceled" ? "gray" : o.status === "partial" ? "amber" : "green"}">${{ canceled: "余量已撤销", partial: "部分成交", pending: "等待成交" }[o.status]}</span></td><td><button class="btn" data-cancel="${o.id}" ${o.status === "canceled" ? "disabled" : ""}>${o.status === "canceled" ? "已模拟撤单" : "模拟撤单"}</button></td></tr>`).join("")}</tbody></table></div></section>`;
}
function review() {
  const items = state.proposals;
  return `<div class="large-stats"><div class="panel large-stat"><h3>本地模拟轮次</h3><strong class="number">${String(state.steps).padStart(2, "0")}</strong><p>由你手动推进，未调用模型</p></div><div class="panel large-stat"><h3>已记录的模拟提案</h3><strong class="number">${String(items.length).padStart(2, "0")}</strong><p>仅保存在当前页面会话</p></div><div class="panel large-stat"><h3>需要继续观察</h3><strong class="number">${String(candidates().filter((c) => c.state === "watch").length).padStart(2, "0")}</strong><p>未完成条件的候选不会生成提案</p></div></div><div class="review-layout"><section class="panel"><div class="panel-header candidate-header"><h2 class="panel-title">决策复盘</h2><span class="badge gray">当前情景</span></div>${items.length ? items.map((c, i) => `<article class="review-case"><div class="review-number mono">0${i + 1}</div><div><h3>${c.name} · ${c.strategy} · 模拟提案</h3><p>${c.summary}</p><p>反证：${c.counter}</p><p>冻结预期 v${c.planRevision}：${escape(c.planNote)}</p><span class="badge green">${c.recordedAt} · 仅记录，未下单</span></div></article>`).join("") : `<div class="empty-state">${icon("book")}<h3>每个判断，都值得留下依据</h3><p>在候选详情中记录一份模拟提案，<br/>这里会保留当时的证据、反证和计划版本。</p><button class="btn" style="margin-top:18px" data-action="watchlist">查看候选${icon("chevron")}</button></div>`}</section><section class="panel"><div class="panel-header"><h2 class="panel-title">研究备忘</h2>${icon("leaf")}</div><div class="panel-body"><div class="review-case" style="padding:0 0 18px"><div><h3>把「看起来强」变成可检验的条件</h3><p>先登记分歧，再冻结参考点。只有核心与题材共同改善，才有资格讨论修复。</p><span class="badge gray">来源：《轮回》· S01 研究解释</span></div></div><div class="review-case" style="padding:18px 0 0"><div><h3>保留反例，不重新定义赢家</h3><p>失效的候选仍保留在研究样本中。复盘提出新假设，不能重写过去的预期。</p><span class="badge gray">待验证的研究原则</span></div></div></div></section></div><section class="panel section-gap"><div class="panel-header"><h2 class="panel-title">本地操作记录</h2><button class="text-button" data-action="export">导出${icon("download")}</button></div><div class="panel-body">${auditList()}</div></section>`;
}
function auditList() {
  return state.audit.length
    ? state.audit
        .slice(0, 12)
        .map(
          (a) =>
            `<div class="audit-line"><time class="mono">${a.time}</time><span>${escape(a.text)}</span></div>`,
        )
        .join("")
    : '<p class="muted" style="font-size:11px;line-height:1.9">还没有操作记录。运行模拟、调整计划或模拟撤单后，记录会显示在这里。</p>';
}
function risk() {
  const a = account();
  const gated =
    state.paused ||
    s().id === "retreat" ||
    a.gross > state.limits.gross ||
    a.dayLossPercent >= state.limits.loss;
  const rows = [
    ["总风险暴露", `${state.limits.gross}%`, "当前持仓与在途买单共同占用预算"],
    ["单一标的", `${state.limits.symbol}%`, "相同标的的新增与已有风险合并计算"],
    ["同一题材", `${state.limits.theme}%`, "把相关交易放在一起看"],
    ["单次订单", `${state.limits.order}%`, "额度不足最小交易单位时不提出新单"],
    [
      "单日亏损闸门",
      `${state.limits.loss}%`,
      `以合成日初净值 ¥${money(a.dayOpenTotal)} 为基准，当前跌幅 ${a.dayLossPercent.toFixed(3)}%`,
    ],
  ];
  return `<div class="policy-grid"><section class="panel"><div class="panel-header"><h2 class="panel-title">模拟风险预算</h2><span class="badge gray">前端演示配置</span></div><div class="panel-body">${rows.map(([title, v, detail]) => `<div class="policy-row"><div><h3>${title}</h3><p>${detail}</p></div><strong class="number">${v}</strong></div>`).join("")}<p class="muted" style="font-size:10px;line-height:1.9;margin-top:16px">这些数值仅用于界面交互，不是用户实盘限额；未连接后端风险引擎。</p></div></section><section class="panel"><div class="panel-header"><h2 class="panel-title">新增风险闸门</h2><span class="badge ${gated ? "amber" : "green"}">${gated ? "新增已停止" : "模拟观察中"}</span></div><div class="panel-body"><div class="guard-card">${icon("shield")}<div><h3>研究判断不能绕过风险约束</h3><p>当前总暴露 ${a.gross.toFixed(1)}%。暂停后不再记录新增提案，仍可查看和撤销预置模拟订单。</p></div></div><button class="btn ${state.paused ? "primary" : "danger"}" style="width:100%" data-action="pause">${icon(state.paused ? "play" : "pause")}${state.paused ? "恢复模拟观察" : "暂停所有新增提案"}</button><div class="divider"></div>${[
    { label: "T+1：当日新买不可卖", pass: true },
    { label: "退潮期停止新增风险", pass: true },
    { label: "未知订单不假定成交或取消", pass: true },
    { label: "模拟工具无法访问真实券商", pass: true },
  ]
    .map(
      (c) =>
        `<div class="check-row"><span>${c.label}</span>${icon("checkCircle")}</div>`,
    )
    .join(
      "",
    )}</div></section></div><section class="panel section-gap"><div class="panel-header"><h2 class="panel-title">风控与操作记录</h2></div><div class="panel-body">${auditList()}</div></section>`;
}

function openModal(title, body, footer = "") {
  modal.innerHTML = `<div class="dialog-top"><h2 id="modal-title">${escape(title)}</h2><button class="icon-button" data-action="close-modal" aria-label="关闭弹窗">${icon("close")}</button></div><div class="dialog-body">${body}</div>${footer ? `<div class="dialog-actions">${footer}</div>` : ""}`;
  if (!modal.open) modal.showModal();
}
function closeModal() {
  if (modal.open) modal.close();
}
function closeDetail() {
  const id = state.selected;
  if (detailDialog.open) detailDialog.close();
  state.selected = null;
  document.querySelector(`[data-detail="${id}"]`)?.focus();
}
function proposalBlock(c) {
  const a = account(),
    notional = c.price * 100;
  const existing = positions().find((p) => p.symbol === c.symbol);
  const existingValue = (existing?.quantity || 0) * c.price;
  const themeValue = positions()
    .filter((p) => p.theme === c.theme)
    .reduce((n, p) => n + p.price * p.quantity, 0);
  const sameNameOrder = state.orders
    .filter((o) => o.name === c.name && o.status !== "canceled")
    .reduce((n, o) => n + (o.quantity - o.filled) * o.price, 0);
  const themeReserved = state.orders
    .filter(
      (o) =>
        o.status !== "canceled" &&
        initialPositions.find((p) => p.name === o.name)?.theme === c.theme,
    )
    .reduce((n, o) => n + (o.quantity - o.filled) * o.price, 0);
  if (state.paused) return "观察已暂停";
  if (s().id === "retreat") return "退潮期禁止新增";
  if (!state.enabled[c.strategy]) return "该策略已暂停";
  if (c.state !== "ready") return "策略条件尚未齐备";
  if (state.proposals.some((p) => p.id === c.id)) return "提案已记录";
  if (notional > a.free || (notional / a.total) * 100 > state.limits.order)
    return "超出模拟单次额度";
  if (
    ((a.holdings + a.reserved + notional) / a.total) * 100 >
    state.limits.gross
  )
    return "超出模拟总暴露";
  if (
    ((existingValue + sameNameOrder + notional) / a.total) * 100 >
    state.limits.symbol
  )
    return "超出模拟单标限额";
  if (
    ((themeValue + themeReserved + notional) / a.total) * 100 >
    state.limits.theme
  )
    return "超出模拟题材限额";
  if (a.dayLossPercent >= state.limits.loss) return "模拟亏损闸门已触发";
  return null;
}
function showDetail(id) {
  const c = candidates().find((c) => c.id === id);
  if (!c) return;
  state.selected = id;
  const blocked = proposalBlock(c);
  detailDialog.innerHTML = `<div class="dialog-top"><h2 id="detail-title">决策依据 <span class="tag-code mono">${c.strategy}</span></h2><button class="icon-button" data-action="close-detail" aria-label="关闭决策详情">${icon("close")}</button></div><div class="dialog-body"><div class="detail-stock"><span class="stock-initial">${c.name.replace("模拟", "")[0]}</span><div><h3>${c.name}</h3><div class="stock-code mono">${c.symbol} · ${c.theme}</div></div><div class="detail-price"><strong class="number">${c.price.toFixed(2)}</strong><p class="${c.change >= 0 ? "positive" : "negative"}">${signed(c.change)}</p></div></div><div class="between" style="margin-bottom:16px"><span class="subtle" style="font-size:11px">${c.signal}</span>${badge(c)}</div><div class="detail-summary">${c.summary}</div><div class="detail-meta"><span>快照 ${time()}</span><span>计划 v${state.planRevision}</span><span>合成证据 · 无实时连接</span></div><section class="detail-section"><h4>${icon("layers")}支持证据</h4>${c.evidence.map((e, i) => `<div class="evidence-row"><span class="mono">E0${i + 1}</span><span>${e}</span></div>`).join("")}</section><section class="detail-section"><h4>${icon("search")}反证审查</h4><div class="detail-callout">${c.counter}</div></section><section class="detail-section"><h4>${icon("shield")}什么会使判断失效</h4><div class="detail-callout red">${c.invalidation}</div></section><section class="detail-section"><h4>${icon("checkCircle")}策略条件检查</h4>${c.checks.map((k) => `<div class="check-row ${k.pass ? "" : "failed"}"><span>${k.label}</span><span class="row" style="font-size:10px">${k.pass ? "满足" : "未满足"}${icon(k.pass ? "checkCircle" : "clock")}</span></div>`).join("")}</section><div class="dialog-caption">演示提案按 100 股检查模拟预算，只记录判断，不预占资金、不产生订单。真正执行仍需独立后端风控验证。</div></div><div class="dialog-actions"><button class="btn" data-action="close-detail">继续观察</button><button class="btn primary" data-propose="${c.id}" ${blocked ? "disabled" : ""}>${icon("plan")}${blocked || "记录模拟提案"}</button></div>`;
  if (!detailDialog.open) detailDialog.showModal();
}
function showSearch() {
  openModal(
    "快速查找",
    `<input id="global-search" class="search-modal-input" type="search" placeholder="搜索候选、题材或功能页面…" aria-label="全局搜索"/><div id="search-results" class="search-results">${searchResults("")}</div>`,
  );
  document.querySelector("#global-search").focus();
}
function searchResults(q) {
  const term = q.trim().toLowerCase();
  const cs = candidates().filter((c) =>
    `${c.name} ${c.symbol} ${c.theme}`.toLowerCase().includes(term),
  );
  const ns = navs.filter((n) => n.label.includes(term));
  if (!cs.length && !ns.length)
    return '<div class="empty-state"><h3>没有找到匹配项</h3><p>试试「算力」「计划」或 SIM.001。</p></div>';
  return `${cs.map((c) => `<button class="search-result" data-search-detail="${c.id}"><span class="stock-initial">${c.name.replace("模拟", "")[0]}</span><div>${c.name}<small>${c.symbol} · ${c.theme}</small></div>${icon("chevron")}</button>`).join("")}${ns.map((n) => `<button class="search-result" data-search-page="${n.id}">${icon(n.icon)}<div>${n.label}<small>工作空间</small></div>${icon("chevron")}</button>`).join("")}`;
}
function runtime() {
  if (state.mode === "live") {
    openModal(
      "DeepSeek Harness · 真实研究",
      market.analysisRuntime(),
      '<button class="btn primary" data-action="close-modal">返回工作台</button>',
    );
    return;
  }
  openModal(
    "Agent 研究流程",
    `<span class="badge gray">界面演示 · 未调用 DeepSeek Harness</span><p style="margin-top:14px">以下是保留的合成研究示例，通过预设步骤演示，不会发送模型请求。真实行情模式已接入独立分析通道，当前状态：${escape(market.analysisStatus())}。</p><ul class="condition-list">${[
      ["01", "市场与题材研究", "读取同一个时点快照，描述市场与主线状态。"],
      ["02", "个股与预期研究", "对照冻结计划，验证候选是否完成联合条件。"],
      ["03", "反证审查", "保留最强反例，列明假设失效的条件。"],
      ["04", "决策协调", "汇总证据，记录提案或继续观察；下单由独立系统管理。"],
    ]
      .map(
        ([n, t, d]) =>
          `<li><span class="mono muted">${n}</span><div><strong>${t}</strong><br/>${d}</div></li>`,
      )
      .join("")}</ul>`,
    '<button class="btn primary" data-action="close-modal">了解流程</button>',
  );
}
function editPlan() {
  openModal(
    "编辑盘前预期",
    `<p>保存为新的模拟计划版本。已有提案保留原版本，新的判断使用更新后的预期。</p><label class="form-label" for="plan-note">我的观察与失效条件</label><textarea id="plan-note" class="form-field" rows="6" maxlength="1000">${escape(state.note)}</textarea>`,
    '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="save-plan">冻结新版本</button>',
  );
}
function editRisk() {
  openModal(
    "调整模拟限额",
    `<p>只影响本页面的提案检查。所有数值为演示参数，不会修改真实账户。</p>${[
      ["gross", "总风险暴露上限", 1, 100],
      ["symbol", "单标的上限", 1, 100],
      ["theme", "同题材上限", 1, 100],
      ["order", "单次订单上限", 0.1, 30],
      ["loss", "单日亏损闸门", 0.1, 20],
    ]
      .map(
        ([id, title, min, max]) =>
          `<label class="form-label" for="limit-${id}">${title}（%）</label><input id="limit-${id}" class="form-field" type="number" min="${min}" max="${max}" step="0.1" value="${state.limits[id]}"/>`,
      )
      .join("")}`,
    '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="save-risk">保存模拟限额</button>',
  );
}
function navigate(page) {
  closeModal();
  closeDetail();
  state.mobileOpen = false;
  state.query = "";
  state.filter = "all";
  if (location.hash === `#${page}`) {
    state.page = page;
    render();
  } else location.hash = page;
}
function changeScenario(id) {
  if (!scenarios[id]) return;
  state.runToken++;
  state.running = false;
  state.scenario = id;
  state.steps = 0;
  state.filter = "all";
  state.query = "";
  state.orders = structuredClone(initialOrders);
  state.proposals = [];
  state.extraEvents = [];
  state.audit = [];
  state.paused = false;
  closeDetail();
  closeModal();
  record(`切换至「${s().label}」，合成持仓价格与模拟订单样本已重置。`);
  render();
  toast(`已切换至${s().label}，所有数据均为合成示例`);
}
function runSimulation() {
  if (state.running || state.paused) return;
  state.running = true;
  const token = ++state.runToken;
  state.steps++;
  render();
  const steps = [
    {
      title: "重新读取合成快照",
      detail: "市场、题材与候选绑定同一模拟时点。",
      role: "市场研究",
    },
    {
      title: "完成反证检查",
      detail:
        s().id === "retreat"
          ? "全市场负反馈仍在扩散，局部反弹不能突破闸门。"
          : "保留中位股修复不足的反例，未确认的候选继续等待。",
      role: "反证审查",
    },
    {
      title: s().id === "retreat" ? "本轮结论：停止新增" : "本轮演示已完成",
      detail:
        s().id === "retreat"
          ? "全部候选维持禁止新增，已有持仓继续按可卖数量管理。"
          : "条件齐备的候选可在详情中记录模拟提案；没有自动下单。",
      role: "决策协调",
    },
  ];
  steps.forEach((step, i) =>
    setTimeout(
      () => {
        if (token !== state.runToken || state.paused) return;
        state.extraEvents.push({ ...step, time: time() });
        if (i === steps.length - 1) {
          state.running = false;
          record(`完成第 ${state.steps} 轮预设模拟，未调用模型或产生交易。`);
          toast("演示流程完成，可以查看候选的决策依据");
        }
        render();
      },
      400 + i * 650,
    ),
  );
}
function exportReview() {
  const lines = [
    "# 轮回 前端演示复盘",
    "",
    "全部为合成数据，未调用模型、未连接行情或交易系统。",
    `情景：${s().label} / ${s().date} ${time()} Asia/Shanghai`,
    `计划版本：v${state.planRevision}`,
    `模拟轮次：${state.steps}`,
    `本地提案：${state.proposals.length}`,
    "",
    "## 冻结预期",
    state.note,
    "",
    "## 提案",
    ...state.proposals.flatMap((c) => [
      `- ${c.name}（${c.symbol}）${c.strategy} / ${c.recordedAt} / 计划 v${c.planRevision}`,
      `  冻结预期：${c.planNote}`,
      `  判断：${c.summary}`,
      `  反证：${c.counter}`,
      `  失效：${c.invalidation}`,
    ]),
    "",
    "## 本地操作",
    ...state.audit.map((a) => `- ${a.time} ${a.text}`),
  ];
  const url = URL.createObjectURL(
    new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = `lunhui-demo-review-${s().id}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("合成复盘已导出为 Markdown");
}

app.addEventListener("change", (e) => {
  if (e.target.id === "scenario") changeScenario(e.target.value);
});
app.addEventListener("input", (e) => {
  if (e.target.id !== "candidate-search") return;
  state.query = e.target.value;
  const filtered = candidates().filter(
    (c) =>
      (state.filter === "all" || c.state === state.filter) &&
      `${c.name} ${c.symbol} ${c.theme} ${c.strategy}`
        .toLowerCase()
        .includes(state.query.toLowerCase()),
  );
  document.querySelector("#candidate-rows").innerHTML =
    candidateTable(filtered);
});
modal.addEventListener("input", (e) => {
  if (e.target.id === "global-search")
    document.querySelector("#search-results").innerHTML = searchResults(
      e.target.value,
    );
});
document.addEventListener("click", (e) => {
  const el = e.target.closest("button,a,[data-action]");
  if (!el) return;
  if (el.dataset.mode) {
    state.mode = el.dataset.mode;
    state.runToken++;
    state.running = false;
    closeModal();
    closeDetail();
    if (
      state.mode === "live" &&
      !["overview", "watchlist"].includes(state.page)
    ) {
      state.page = "overview";
      location.hash = "overview";
    }
    market.setActive(state.mode === "live");
    render();
    return;
  }
  if (el.dataset.detail) {
    showDetail(el.dataset.detail);
    return;
  }
  if (el.dataset.searchDetail) {
    closeModal();
    showDetail(el.dataset.searchDetail);
    return;
  }
  if (el.dataset.searchPage) {
    navigate(el.dataset.searchPage);
    return;
  }
  if (el.dataset.filter) {
    state.filter = el.dataset.filter;
    render();
    return;
  }
  if (el.dataset.range) {
    state.chartRange = el.dataset.range;
    render();
    return;
  }
  if (el.dataset.toggle) {
    const id = el.dataset.toggle;
    state.enabled[id] = !state.enabled[id];
    record(`${id} 模拟策略${state.enabled[id] ? "恢复" : "暂停"}。`);
    render();
    toast(`${id} 已${state.enabled[id] ? "恢复" : "暂停"}，仅影响本地演示`);
    return;
  }
  if (el.dataset.playbook) {
    const p = playbooks.find((p) => p.id === el.dataset.playbook);
    openModal(
      `${p.name} · 退出条件`,
      `<span class="badge gray">${p.id} · 研究规则</span><p style="margin-top:18px">${p.exit}</p><div class="detail-callout red" style="margin-top:18px">退出意图与成交分开记录。当日新买受 T+1 约束，缺乏流动性时无法保证按止损价退出。</div>`,
    );
    return;
  }
  if (el.dataset.position) {
    const p = positions().find((p) => p.id === el.dataset.position);
    openModal(
      `${p.name} · 持仓管理`,
      `<div class="between"><span class="badge gray">${p.symbol}</span><span class="tag-code">${p.strategy}</span></div><div class="policy-row"><div><h3>总持仓</h3><p>其中当日买入 ${p.quantity - p.sellable} 股</p></div><strong>${p.quantity} 股</strong></div><div class="policy-row"><div><h3>当前可卖</h3><p>可卖数量与总持仓单独维护</p></div><strong>${p.sellable} 股</strong></div><div class="detail-callout ${s().id === "retreat" ? "red" : ""}" style="margin-top:18px">${p.sellable === 0 ? "全部为当日买入，T+1 锁定。即使形成退出意图，也不能显示为已卖出。" : s().id === "retreat" ? `修复假设失效，可卖 ${p.sellable} 股进入退出评估；其余 ${p.quantity - p.sellable} 股仍受 T+1 约束。` : "继续按已登记计划观察。价格边界、题材假设或风险预算失效时再评估退出。"}</div><p style="margin-top:15px">这是持仓管理界面演示，不会创建卖出订单。</p>`,
    );
    return;
  }
  if (el.dataset.cancel) {
    const o = state.orders.find((o) => o.id === el.dataset.cancel);
    if (!o || o.status === "canceled") return;
    openModal(
      "确认模拟撤单",
      `<p>${o.name} · ${o.id}</p><div class="policy-row"><div><h3>保留已成交数量</h3><p>撤单不会回滚已成交部分</p></div><strong>${o.filled} 股</strong></div><div class="policy-row"><div><h3>撤销未成交余量</h3><p>模拟确认后释放对应的界面预占</p></div><strong>${o.quantity - o.filled} 股</strong></div><p style="margin-top:16px">此操作仅修改本页预置订单样本。</p>`,
      `<button class="btn" data-action="close-modal">保留订单</button><button class="btn primary" data-confirm-cancel="${o.id}">确认模拟撤单</button>`,
    );
    return;
  }
  if (el.dataset.confirmCancel) {
    const o = state.orders.find((o) => o.id === el.dataset.confirmCancel);
    if (!o || o.status === "canceled") return;
    const remaining = o.quantity - o.filled;
    o.status = "canceled";
    record(
      `${o.name} 模拟撤销余量 ${remaining} 股，保留已成交 ${o.filled} 股，释放界面预占 ¥${money(remaining * o.price, 2)}。`,
    );
    closeModal();
    render();
    toast(`已模拟撤销 ${remaining} 股，已成交 ${o.filled} 股保持不变`);
    return;
  }
  if (el.dataset.propose) {
    const c = candidates().find((c) => c.id === el.dataset.propose);
    const reason = proposalBlock(c);
    if (reason) {
      toast(reason);
      return;
    }
    state.proposals.push({
      ...structuredClone(c),
      recordedAt: time(),
      planRevision: state.planRevision,
      planNote: state.note,
    });
    record(
      `${c.name} ${c.strategy} 模拟提案已记录，计划 v${state.planRevision}；未下单、未预占。`,
    );
    render();
    showDetail(c.id);
    toast("模拟提案已记录，可在研究与复盘中查看");
    return;
  }
  const action = el.dataset.action;
  if (!action) return;
  if (
    ["overview", "watchlist", "plans", "portfolio", "review", "risk"].includes(
      action,
    )
  ) {
    navigate(action);
    return;
  }
  switch (action) {
    case "menu":
      state.mobileOpen = true;
      render();
      document.querySelector(".sidebar .nav-link").focus();
      break;
    case "close-menu":
      state.mobileOpen = false;
      render();
      document.querySelector('[data-action="menu"]').focus();
      break;
    case "close-modal":
      closeModal();
      break;
    case "close-detail":
      closeDetail();
      break;
    case "search":
      if (state.mode === "live") market.addDialog();
      else showSearch();
      break;
    case "runtime":
      runtime();
      break;
    case "themes":
      navigate("watchlist");
      break;
    case "about":
      openModal(
        "轮回研究空间",
        `<p>围绕周期、情绪、题材与预期差构建的智能交易工作台。真实行情模式已接入腾讯公开报价与日 K；模拟研究模式使用合成示例。</p><div class="divider"></div><p>你可以切换情景、检查证据、记录模拟提案、调整模拟计划，以及查看持仓与撤单状态。页面刷新后恢复初始演示。</p>`,
      );
      break;
    case "notifications":
      if (state.mode === "live") {
        openModal(
          "行情连接说明",
          `<p>通过本机服务读取腾讯公开报价。盘中每 15 秒刷新，休市每 60 秒刷新；切到后台或模拟模式时暂停行情轮询。数据可能延迟，请以单只证券的报价时间为准。</p><div class="divider"></div><p>真实分析按点击单轮运行，覆盖 4 指数和前 4 只自选；不自动重跑模型，不产生委托。Harness 状态：${escape(market.analysisStatus())}。</p>`,
        );
        break;
      }
      openModal(
        "模拟事件",
        `<span class="badge gray">${s().label} · 合成时间线</span><div class="timeline" style="padding-left:0;padding-right:0;margin-top:10px">${[
          ...s().events,
          ...state.extraEvents,
        ]
          .slice(-6)
          .reverse()
          .map(
            (x) =>
              `<div class="timeline-item"><div class="timeline-node"></div><div class="timeline-title">${x.title}<time>${x.time}</time></div><div class="timeline-detail">${x.detail}</div></div>`,
          )
          .join("")}</div>`,
      );
      break;
    case "pause":
      state.paused = !state.paused;
      if (state.paused) {
        state.runToken++;
        state.running = false;
      }
      record(
        state.paused
          ? "暂停新增模拟提案，正在进行的演示已中止。"
          : "恢复模拟观察，不补发暂停期间的任务。",
      );
      render();
      toast(
        state.paused
          ? "已暂停，仍可查看已有记录与模拟订单"
          : "已恢复观察，可手动推进下一轮模拟",
      );
      break;
    case "run":
      runSimulation();
      break;
    case "clear-filters":
      state.filter = "all";
      state.query = "";
      render();
      break;
    case "edit-plan":
      editPlan();
      break;
    case "save-plan": {
      const note = document.querySelector("#plan-note").value.trim();
      if (note.length < 8) {
        toast("请至少写下 8 个字符的观察与失效条件");
        return;
      }
      state.note = note;
      state.planRevision++;
      record(`冻结模拟计划 v${state.planRevision}，既有提案保留原版本。`);
      closeModal();
      render();
      toast(`已冻结为计划 v${state.planRevision}`);
      break;
    }
    case "edit-risk":
      editRisk();
      break;
    case "save-risk": {
      const fields = ["gross", "symbol", "theme", "order", "loss"];
      const limits = {};
      for (const key of fields) {
        const input = document.querySelector(`#limit-${key}`);
        if (!input.value || !input.checkValidity()) {
          input.reportValidity();
          return;
        }
        limits[key] = Number(input.value);
      }
      if (
        limits.symbol > limits.gross ||
        limits.theme > limits.gross ||
        limits.order > limits.symbol
      ) {
        toast("请满足：单次订单 ≤ 单标的 ≤ 总暴露，题材 ≤ 总暴露");
        return;
      }
      state.limits = limits;
      record("模拟风险限额已更新，仅影响前端提案检查。");
      closeModal();
      render();
      toast("模拟限额已更新");
      break;
    }
    case "export":
      exportReview();
      break;
    case "reset":
      openModal(
        "重置当前演示",
        "<p>重置模拟订单、提案和运行记录。策略启用状态、预期和限额将恢复默认，当前合成情景保留。</p>",
        '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="confirm-reset">重置演示</button>',
      );
      break;
    case "confirm-reset":
      state.enabled = { S01: true, S02: true };
      state.limits = { gross: 30, symbol: 10, theme: 20, order: 2.5, loss: 1 };
      state.note =
        "主线分歧后，优先观察核心与题材的共同修复。\n确认窗口未完成时保持观察；退潮期停止新增风险。";
      state.planRevision = 1;
      changeScenario(state.scenario);
      toast("演示已恢复初始状态");
      break;
  }
});
window.addEventListener("hashchange", () => {
  closeModal();
  closeDetail();
  state.page = fromHash();
  if (!["overview", "watchlist"].includes(state.page)) state.mode = "demo";
  market.setActive(state.mode === "live");
  state.mobileOpen = false;
  state.query = "";
  state.filter = "all";
  render();
  window.scrollTo({ top: 0, behavior: "instant" });
});
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    closeDetail();
    if (state.mode === "live") market.addDialog();
    else showSearch();
  }
  if (
    e.key === "Escape" &&
    state.mobileOpen &&
    !modal.open &&
    !detailDialog.open
  ) {
    state.mobileOpen = false;
    render();
    document.querySelector('[data-action="menu"]').focus();
  }
  if (
    e.key === "Tab" &&
    state.mobileOpen &&
    !modal.open &&
    !detailDialog.open
  ) {
    const focusables = [
      ...document.querySelector(".sidebar").querySelectorAll("button,a[href]"),
    ];
    const first = focusables[0],
      last = focusables.at(-1);
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
});
detailDialog.addEventListener("cancel", (e) => {
  e.preventDefault();
  closeDetail();
});
for (const d of [modal, detailDialog])
  d.addEventListener("click", (e) => {
    if (e.target !== d) return;
    const r = d.getBoundingClientRect();
    if (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      d === modal ? closeModal() : closeDetail();
  });
render();
market.setActive(state.mode === "live");

matchMedia("(max-width: 760px)").addEventListener("change", () => {
  state.mobileOpen = false;
  render();
});

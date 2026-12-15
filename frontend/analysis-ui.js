const ACTIVE = new Set(["queued", "collecting", "running"]);
const STATUSES = new Set([...ACTIVE, "completed", "failed", "cancelled"]);
const LABELS = {
  queued: "等待执行",
  collecting: "冻结行情",
  running: "分析进行中",
  completed: "分析已完成",
  failed: "分析失败",
  cancelled: "已取消",
};
const BASIS = {
  CURRENT: "当前快照",
  HISTORICAL: "历史行情",
  INSUFFICIENT: "证据不足",
};
const SETUP =
  "请在仓库根目录运行 npm run codex:login，使用 ChatGPT 订阅账户登录本项目的 Codex CLI。";
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ],
  );
const list = (value) => (Array.isArray(value) ? value : []);
const text = (value) =>
  typeof value === "string"
    ? value
    : value == null
      ? ""
      : JSON.stringify(value, null, 2);
const stamp = (value) => {
  const date = new Date(value ?? "");
  return Number.isFinite(date.getTime())
    ? date.toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" })
    : "—";
};
const evidenceId = (item, index) =>
  String(item?.id ?? item?.evidenceId ?? item?.evidence_id ?? `E${index + 1}`);
const evidenceDomId = (id) => `analysis-evidence-${encodeURIComponent(id)}`;

// Requests run only after a click. This module never schedules model invocation.
export function createAnalysisUI({ onChange, toast, getSymbols }) {
  const state = {
    active: false,
    loaded: false,
    configured: false,
    runtime: null,
    setupMessage: SETUP,
    requestToken: null,
    activeRunId: null,
    run: null,
    statusLoading: false,
    submitting: false,
    cancelling: false,
    polling: false,
    uncertainStart: false,
    error: null,
    researchDate: "",
    offline: !navigator.onLine,
  };
  const expanded = new Set();
  let timer;
  const changed = () => onChange();
  const busy = () =>
    Boolean(
      state.activeRunId ||
        state.submitting ||
        state.cancelling ||
        state.uncertainStart,
    );
  const canStart = () =>
    state.active &&
    state.loaded &&
    state.configured &&
    Boolean(state.requestToken) &&
    !state.statusLoading &&
    !busy() &&
    !state.offline;
  const detailsOpen = (key) => (expanded.has(key) ? " open" : "");
  const runLabel = () =>
    state.activeRunId
      ? state.run?.id === state.activeRunId && ACTIVE.has(state.run.status)
        ? LABELS[state.run.status]
        : "同步任务中"
      : state.run
        ? LABELS[state.run.status]
        : state.configured
          ? "已配置 · 待运行"
          : state.loaded
            ? "待配置"
            : "检查运行环境";

  async function request(path, { method = "GET", body } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(path, {
        method,
        cache: "no-store",
        signal: controller.signal,
        headers:
          method === "POST"
            ? {
                "Content-Type": "application/json",
                "X-Analysis-Token": state.requestToken || "",
              }
            : undefined,
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      });
      let data;
      try {
        data = await response.json();
      } catch {
        throw new Error("分析服务返回了无法读取的响应。");
      }
      if (!response.ok)
        throw new Error(
          typeof data?.error?.message === "string"
            ? data.error.message
            : `分析服务响应 ${response.status}。`,
        );
      return data;
    } catch (error) {
      if (error.name === "AbortError") throw new Error("分析服务响应超时。");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  function acceptRun(run) {
    if (!run || typeof run.id !== "string" || !STATUSES.has(run.status))
      throw new Error("分析任务响应格式异常。");
    const previous = JSON.stringify(state.run);
    if (!state.run && run.researchDate) state.researchDate = run.researchDate;
    state.run = run;
    state.activeRunId = ACTIVE.has(run.status) ? run.id : null;
    // Historical reports keep their own model. The runtime panel describes the next run.
    if (run.runtime && !state.runtime) state.runtime = run.runtime;
    return previous !== JSON.stringify(run);
  }
  function schedule() {
    clearTimeout(timer);
    if (state.activeRunId && !state.offline && !document.hidden)
      timer = setTimeout(poll, 2000);
  }
  async function refreshStatus() {
    if (
      state.statusLoading ||
      state.submitting ||
      state.cancelling ||
      state.polling ||
      state.offline
    )
      return;
    state.statusLoading = true;
    changed();
    try {
      const data = await request("/api/analysis/status");
      if (typeof data?.configured !== "boolean")
        throw new Error("运行环境响应格式异常。");
      state.loaded = true;
      state.configured = data.configured;
      state.runtime = data.runtime || null;
      state.requestToken =
        typeof data.requestToken === "string" ? data.requestToken : null;
      state.setupMessage =
        typeof data.setupMessage === "string" && data.setupMessage
          ? data.setupMessage
          : SETUP;
      if (data.latestRun) acceptRun(data.latestRun);
      const activeId =
        typeof data.activeRunId === "string" && data.activeRunId
          ? data.activeRunId
          : null;
      state.activeRunId =
        activeId ||
        (ACTIVE.has(data.latestRun?.status) ? data.latestRun.id : null);
      state.uncertainStart = false;
      state.error = null;
    } catch (error) {
      state.error = error.message || "无法连接分析服务。";
    } finally {
      state.statusLoading = false;
      changed();
      schedule();
    }
  }
  async function poll() {
    if (
      !state.activeRunId ||
      state.statusLoading ||
      state.polling ||
      state.offline
    )
      return;
    const id = state.activeRunId;
    state.polling = true;
    try {
      const run = await request(`/api/analysis/runs/${encodeURIComponent(id)}`);
      if (state.activeRunId !== id) return;
      const hadError = Boolean(state.error);
      const updated = acceptRun(run);
      state.error = null;
      if (updated || hadError) changed();
    } catch (error) {
      if (state.activeRunId === id) {
        state.error = `${error.message || "任务状态读取失败。"} 任务可能仍在服务端运行。`;
        changed();
      }
    } finally {
      state.polling = false;
      schedule();
    }
  }
  async function start() {
    if (!canStart()) return;
    state.submitting = true;
    state.error = null;
    changed();
    let reconcile = false;
    let submissionError;
    const previousRunId = state.run?.id;
    try {
      const run = await request("/api/analysis/runs", {
        method: "POST",
        body: {
          symbols: getSymbols(),
          ...(state.researchDate ? { researchDate: state.researchDate } : {}),
        },
      });
      acceptRun(run);
      expanded.clear();
      toast(state.researchDate
        ? `已提交 ${state.researchDate} 历史行情分析`
        : "已提交一轮真实分析，正在冻结行情证据");
    } catch (error) {
      // A lost response is not proof that the server rejected the request.
      state.uncertainStart = true;
      submissionError = error.message || "提交结果未知。";
      state.error = `${submissionError} 正在核对服务端任务，请勿重复提交。`;
      reconcile = true;
    } finally {
      state.submitting = false;
      changed();
      schedule();
    }
    if (reconcile) {
      await refreshStatus();
      if (
        !state.activeRunId &&
        state.run?.id === previousRunId &&
        !state.uncertainStart
      ) {
        state.error = `${submissionError} 未发现新任务，可检查配置后重试。`;
        changed();
      }
    }
  }
  async function cancel() {
    if (!state.activeRunId || state.cancelling || !state.requestToken) return;
    const id = state.activeRunId;
    state.cancelling = true;
    changed();
    try {
      const run = await request(
        `/api/analysis/runs/${encodeURIComponent(id)}/cancel`,
        { method: "POST" },
      );
      if (state.activeRunId === id) acceptRun(run);
      state.error = null;
      toast(
        run.status === "cancelled"
          ? "分析已取消"
          : "已请求取消，等待服务端确认",
      );
    } catch (error) {
      state.error = `${error.message || "取消失败。"} 取消尚未确认，任务可能继续运行。`;
    } finally {
      state.cancelling = false;
      changed();
      schedule();
    }
  }
  const entries = () => list(state.run?.context?.evidence);
  function citations(ids) {
    const available = new Set(entries().map(evidenceId));
    return list(ids)
      .map((id) =>
        available.has(String(id))
          ? `<button class="analysis-evidence-chip" data-analysis="evidence" data-evidence="${esc(id)}" aria-label="查看证据 ${esc(id)}">${esc(id)}</button>`
          : `<span class="analysis-evidence-chip missing">${esc(id)} · 引用未找到</span>`,
      )
      .join("");
  }
  function bullets(values, emptyText) {
    return list(values).length
      ? `<ul class="analysis-list">${values.map((item) => `<li>${esc(text(item))}</li>`).join("")}</ul>`
      : `<p class="analysis-muted">${esc(emptyText)}</p>`;
  }
  function evidencePanel() {
    const evidence = entries();
    const context = state.run?.context;
    if (!context) return "";
    return `<details class="analysis-evidence" data-analysis-detail="evidence"${detailsOpen("evidence")}><summary>冻结证据 <span>${evidence.length} 条 · 可展开核对</span></summary><div class="analysis-evidence-body">${
      evidence.length
        ? evidence
            .map((item, index) => {
              const id = evidenceId(item, index);
              return `<details class="analysis-evidence-item" id="${esc(evidenceDomId(id))}" data-analysis-detail="${esc(`evidence:${id}`)}"${detailsOpen(`evidence:${id}`)}><summary><span class="mono">${esc(id)}</span><span>${esc(item?.label || item?.title || item?.kind || item?.type || "行情证据")}</span></summary><pre>${esc(text(item))}</pre></details>`;
            })
            .join("")
        : '<p class="analysis-muted">本次任务尚未提供可引用证据。</p>'
    }${context.quality != null ? `<details class="analysis-evidence-item" data-analysis-detail="quality"${detailsOpen("quality")}><summary>数据质量摘要</summary><pre>${esc(text(context.quality))}</pre></details>` : ""}</div></details>`;
  }
  function resultPanel() {
    const result = state.run?.result;
    if (
      state.run?.status !== "completed" ||
      !result ||
      typeof result.summary !== "string"
    )
      return "";
    const view =
      result.marketView && typeof result.marketView === "object"
        ? result.marketView
        : {};
    return `<div class="analysis-report"><div class="analysis-conclusion"><span class="badge ${result.conclusion === "WATCH" ? "green" : "gray"}">${result.conclusion === "WATCH" ? "继续观察 · WATCH" : "保持等待 · WAIT"}</span><span>研究结论 · 不产生订单</span></div><p class="analysis-muted">模型生成的研究判断，需核对证据。结构与证据引用校验不代表事实验证。</p><p class="analysis-summary">${esc(result.summary)}</p><section class="analysis-view"><div class="analysis-section-heading"><h3>样本观察</h3><span class="badge gray">${esc(BASIS[view.basis] || "依据未标注")} · 周期未判定</span></div><p>${esc(view.text || "本次结果未提供样本观察。")}</p><div class="analysis-citations">${citations(view.evidenceIds)}</div><p class="analysis-muted">仅涵盖本轮提供的证券样本，不能外推全市场或题材周期。</p></section><div class="analysis-observations">${list(
      result.observations,
    )
      .map(
        (observation) =>
          `<article class="analysis-observation"><div class="analysis-section-heading"><h3 class="mono">${esc(observation.symbol)}</h3><div class="row"><span class="badge gray">${esc(BASIS[observation.basis] || "依据未标注")}</span><span class="badge ${observation.stance === "WATCH" ? "green" : "gray"}">${observation.stance === "WATCH" ? "观察" : "等待"}</span></div></div><p>${esc(observation.thesis)}</p><div class="analysis-citations">${citations(observation.evidenceIds)}</div><dl class="analysis-counter"><div><dt>反证</dt><dd>${esc(text(observation.counterEvidence) || "未提供反证说明")}</dd></div><div><dt>失效条件</dt><dd>${esc(observation.invalidation || "未提供失效条件")}</dd></div></dl></article>`,
      )
      .join(
        "",
      )}</div><div class="analysis-report-grid"><section><h3>需要留意的风险</h3>${bullets(result.risks, "本次结果未列出风险；不代表没有风险。")}</section><section><h3>数据缺口</h3>${bullets(result.missingData, "本次结果未列出数据缺口。")}</section></div><section class="analysis-next-checks"><h3>下一步核验</h3>${bullets(result.nextChecks, "本次结果未给出后续核验项。")}</section></div>`;
  }
  function progressPanel() {
    const progress = list(state.run?.progress);
    if (!state.run) return "";
    const active = Boolean(state.activeRunId);
    const shown = active ? progress.slice(-4) : progress;
    const rows = shown
      .map(
        (item) =>
          `<li><time>${esc(stamp(item.at))}</time><div><strong>${esc(item.stage)}</strong><p>${esc(item.message)}</p></div></li>`,
      )
      .join("");
    if (active)
      return `<div class="analysis-progress"><div class="analysis-progress-heading"><span class="run-progress" aria-hidden="true"><span></span><span></span><span></span></span><strong>${esc(runLabel())}</strong><span>状态每 2 秒同步</span></div>${rows ? `<ol>${rows}</ol>` : '<p class="analysis-muted">等待服务端进度。行情冻结后才会调用模型。</p>'}</div>`;
    return `<details class="analysis-progress-history" data-analysis-detail="progress"${detailsOpen("progress")}><summary>运行记录 <span>${progress.length} 项</span></summary><ol>${rows || "<li>尚无运行记录。</li>"}</ol></details>`;
  }
  function render() {
    const run = state.run;
    const context = run?.context;
    const universe = list(context?.universe)
      .map((item) => (typeof item === "string" ? item : item?.symbol))
      .filter(Boolean);
    const runtime = run?.runtime || state.runtime;
    const terminalError = run?.status === "failed" ? run.error : null;
    const hasResult =
      run?.status === "completed" && typeof run.result?.summary === "string";
    let empty = "";
    if (!run)
      empty = `<div class="analysis-empty"><span class="analysis-empty-mark" aria-hidden="true">◎</span><div><h3>${!state.loaded ? "正在检查研究环境" : state.configured ? "还没有运行真实分析" : "完成本机配置后开始分析"}</h3><p>${state.configured ? "点击运行后，先冻结本轮行情，再由 Codex CLI 生成带证据、反证与数据缺口的中文报告。这里不填充模板结论。" : esc(state.setupMessage)}</p></div></div>`;
    return `<section class="panel analysis-panel" id="analysis-report"><div class="panel-header"><div><h2 class="panel-title">Agent 研究报告 <span class="badge gray">单轮 · 只读分析</span></h2><p class="panel-kicker">4 指数 + 前 4 只自选 · 最多 8 只 · 仅点击后运行</p></div><span class="badge ${run?.status === "completed" ? "green" : run?.status === "failed" || !state.configured ? "amber" : "gray"}">${esc(runLabel())}</span></div><div class="analysis-body">${dateControls()}${state.error ? `<p class="analysis-error" role="alert">${esc(state.error)}</p>` : ""}${state.offline ? '<p class="analysis-error" role="status">网络已断开，运行状态尚未更新；恢复连接后继续核对。</p>' : ""}${state.loaded && !state.configured && run ? `<p class="analysis-setup">${esc(state.setupMessage)}</p>` : ""}${empty}${run ? `<div class="analysis-run-meta"><span>运行 <code>${esc(run.id)}</code></span><span>开始 ${esc(stamp(run.createdAt))}</span>${run.completedAt ? `<span>结束 ${esc(stamp(run.completedAt))}</span>` : ""}<span>${esc(runtime?.name || "Codex CLI")}${runtime?.version ? ` ${esc(runtime.version)}` : ""} · ${esc(runtime?.model || "模型未标注")}${runtime?.reasoningEffort ? ` · ${esc(runtime.reasoningEffort)}` : ""}</span></div>${context ? `<div class="analysis-snapshot">${context.researchDate ? `<span>历史研究日期</span><strong>${esc(context.researchDate)}</strong><span>日 K 截止日</span>` : ""}<span>证据采集冻结时间</span><strong>${esc(stamp(context.asOf))}</strong><span>北京时间</span>${universe.length ? `<p>${universe.map(esc).join(" · ")}</p>` : ""}${run.snapshotId ? `<code>${esc(run.snapshotId)}</code>` : ""}</div>` : ""}` : ""}${progressPanel()}${terminalError ? `<div class="analysis-failure"><h3>本轮未生成可用报告</h3><p>${esc(terminalError.message || "分析执行失败，请检查运行环境后重试。")}</p><small>${esc(terminalError.code || "")}</small></div>` : ""}${run?.status === "cancelled" ? '<div class="analysis-failure"><h3>本轮分析已取消</h3><p>未生成新的研究结论。重新运行将冻结新的行情快照。</p></div>' : ""}${run?.status === "completed" && !hasResult ? '<p class="analysis-error">任务已结束，但未返回可展示的完整报告；这里不生成替代结论。</p>' : ""}${resultPanel()}${list(context?.limitations).length ? `<section class="analysis-limitations"><h3>本轮证据边界</h3>${bullets(context.limitations, "")}</section>` : ""}${evidencePanel()}</div><div class="analysis-panel-footer"><p>每轮冻结独立快照。追加或删除自选不改变已有报告；重新运行取当前清单的前 4 只。</p><div class="row"><button class="btn" data-analysis="status" ${state.statusLoading || state.offline ? "disabled" : ""}>${state.statusLoading ? "检查中…" : !state.configured ? "检查配置" : "同步状态"}</button>${actions()}</div></div></section>`;
  }
  function dateControls() {
    const yesterday = new Date(Date.now() + 8 * 3600_000 - 86400_000).toISOString().slice(0, 10);
    return `<div class="analysis-date-controls"><label>研究日期 <input type="date" data-analysis-date aria-label="历史研究日期" value="${esc(state.researchDate)}" max="${yesterday}" ${busy() ? "disabled" : ""}></label><button class="btn" data-analysis="latest" ${busy() || !state.researchDate ? "disabled" : ""}>使用最新快照</button><p>${state.researchDate ? `仅研究截至 ${esc(state.researchDate)} 的完整日 K，不包含后续报价。` : "留空使用最新报价；选择过去日期可运行历史日线研究。"}</p></div>`;
  }
  function actions() {
    if (state.activeRunId)
      return `<button class="btn" data-analysis="cancel" ${state.cancelling || !state.requestToken || state.offline ? "disabled" : ""}>${state.cancelling ? "正在取消…" : "取消本轮分析"}</button>`;
    const label = state.submitting
      ? "正在提交…"
      : state.uncertainStart
        ? "等待状态确认"
        : state.run?.status === "failed"
          ? "重试分析"
          : state.researchDate ? `分析 ${state.researchDate}` : "运行一轮分析";
    return `<button class="btn primary" data-analysis="start" ${canStart() ? "" : "disabled"}>${label}</button>`;
  }
  function sourcePanel() {
    const completed =
      state.run?.status === "completed" && Boolean(state.run.result);
    return `<section class="panel market-next"><div class="panel-body"><div class="wb-cap">分析流程</div><h3>先有事实，再有判断</h3><p>${state.activeRunId ? "本轮真实分析正在进行，报告将保留冻结时点与证据引用。" : completed ? "本轮真实报告已返回。结论仅覆盖冻结样本，行情更新不会自动重跑模型。" : state.configured ? "Codex CLI 已配置，可手动运行真实分析；尚未得到本轮成功报告。" : state.loaded ? "真实分析通道已接入，等待本项目的 Codex CLI 登录。当前没有模板分析结果。" : "正在检查本机 Codex CLI 配置与最近任务。"}</p><div class="market-pipeline"><span class="badge green">01 行情</span><span>→</span><span class="badge ${completed ? "green" : "gray"}">02 研究</span><span>→</span><span class="badge gray">03 只读</span></div><button class="text-button" data-analysis="report">查看分析面板</button></div></section>`;
  }
  function runtimeMarkup() {
    return `<span class="badge ${state.configured ? "green" : "amber"}">${esc(runLabel())}</span><p class="analysis-runtime-copy">真实分析通道已接入本机 Codex CLI。${state.configured ? "点击“运行一轮分析”会使用 ChatGPT 订阅额度。" : esc(state.setupMessage)}</p><dl class="market-facts"><div><dt>运行时</dt><dd>${esc(state.runtime?.name || "Codex CLI")}</dd></div><div><dt>版本</dt><dd>${esc(state.runtime?.version || "待检测")}</dd></div><div><dt>模型</dt><dd>${esc(state.runtime?.model || "待配置")}${state.runtime?.reasoningEffort ? ` · ${esc(state.runtime.reasoningEffort)}` : ""}</dd></div><div><dt>最近任务</dt><dd>${esc(state.run?.id || "尚无任务")}</dd></div></dl><p>每轮分析：冻结行情 → 读取证据 → 模型研究与反证 → 结构与证据引用校验后展示。报告仅给出 WATCH / WAIT，不创建委托。</p>`;
  }

  document.addEventListener("click", (event) => {
    const element = event.target.closest("[data-analysis]");
    if (!element || element.disabled) return;
    const action = element.dataset.analysis;
    if (action === "latest" && !busy()) {
      state.researchDate = "";
      changed();
    }
    if (action === "start") start();
    if (action === "cancel") cancel();
    if (action === "status") refreshStatus();
    if (action === "report")
      document
        .getElementById("analysis-report")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (action === "evidence") {
      const id = element.dataset.evidence;
      expanded.add("evidence");
      expanded.add(`evidence:${id}`);
      changed();
      document
        .getElementById(evidenceDomId(id))
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  });
  document.addEventListener("change", (event) => {
    if (event.target.dataset?.analysisDate === undefined || busy()) return;
    state.researchDate = event.target.value || "";
    changed();
  });
  document.addEventListener(
    "toggle",
    (event) => {
      const key = event.target.dataset?.analysisDetail;
      if (!key) return;
      if (event.target.open) expanded.add(key);
      else expanded.delete(key);
    },
    true,
  );
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(timer);
    else if (state.activeRunId) poll();
  });
  window.addEventListener("offline", () => {
    state.offline = true;
    clearTimeout(timer);
    changed();
  });
  window.addEventListener("online", () => {
    state.offline = false;
    refreshStatus();
  });

  return {
    render,
    actions,
    sourcePanel,
    runtimeMarkup,
    refreshStatus,
    statusLabel: runLabel,
    subtitle: () =>
      state.activeRunId
        ? "真实分析进行中"
        : state.run?.status === "completed"
          ? "真实报告已返回"
          : state.configured
            ? "Codex CLI 已配置 · 待运行"
            : state.loaded
              ? "Codex CLI 待配置"
              : "检查 Codex CLI 配置",
    setActive(active) {
      state.active = active;
      if (!state.loaded && !state.statusLoading) refreshStatus();
      else schedule();
    },
  };
}

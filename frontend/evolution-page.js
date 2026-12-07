// The evolution tab: four sub-pages. 今天 and 改动 show the evolution ledger
// (the mode tab's), drawn and read by evolution-views.js. 周期研判 and AI 分析
// host the kept modules unchanged. Only what is on screen is active. The page
// reads nothing itself, and the analysis takes its symbols from the caller's
// getSymbols as given, so holdings never reach it from here.
import { esc } from "./page-io.js";
import { createCycleReviewUI } from "./cycle-review-ui.js";
import { createAnalysisUI } from "./analysis-ui.js";
import { createEvolutionData } from "./evolution-views.js";

export const EVOLUTION_SUBS = [["today", "今天"], ["changes", "改动"], ["cycle", "周期研判"], ["ai", "AI 分析"]];

// The sub-page to show: an unknown one is 今天.
const subOf = (sub) => (EVOLUTION_SUBS.some(([id]) => id === sub) ? sub : "today");

export function createEvolutionPage({
  onChange, toast, getSymbols,
  cycleReviewUI = createCycleReviewUI({ onChange }),
  analysisUI = createAnalysisUI({ onChange, toast, getSymbols }),
  ledgerData = createEvolutionData({ onChange }),
}) {
  const modules = { cycle: cycleReviewUI, ai: analysisUI };
  let activeModule = null; // the key in `modules` now active; both start inactive
  let runtimeOpen = false;

  // <details> toggles do not bubble, so this listens while capturing. The
  // disclosure keeps its state across the shell's re-renders.
  globalThis.document?.addEventListener("toggle", (event) => {
    if (event.target?.matches?.("[data-evolution-runtime]")) runtimeOpen = event.target.open;
  }, true);

  const nav = (current) => `<nav class="wb-subnav" aria-label="进化的子页">${EVOLUTION_SUBS.map(([id, label]) =>
    `<a href="#evolution/${esc(id)}"${id === current ? ' aria-current="page"' : ""}>${esc(label)}</a>`).join("")}</nav>`;

  function body(sub) {
    if (sub === "cycle") return cycleReviewUI.render();
    if (sub === "ai")
      return `${analysisUI.actions()}${analysisUI.render()}${analysisUI.sourcePanel()}` +
        `<details data-evolution-runtime${runtimeOpen ? " open" : ""}><summary>运行环境</summary>${analysisUI.runtimeMarkup()}</details>`;
    return ledgerData.render(sub);
  }

  return {
    render(sub) {
      const current = subOf(sub);
      return nav(current) + body(current);
    },
    // Tells the modules only when which one should be active changes: the
    // module leaving is turned off before the one arriving is turned on.
    setActive(active, sub) {
      const shown = subOf(sub);
      ledgerData.setActive(active && (shown === "today" || shown === "changes") ? shown : null);
      const next = active && Object.hasOwn(modules, shown) ? shown : null;
      if (next === activeModule) return;
      activeModule = next;
      for (const [key, module] of Object.entries(modules)) if (key !== next) module.setActive(false);
      if (next) modules[next].setActive(true);
    },
  };
}

import {
  HARNESS_VERSION,
  DEFAULT_MODEL,
  REASONING_EFFORT,
  checkCodexLoginAsync,
} from "../apps/research-worker/lib/codex-runtime.mjs";

export const CODEX_RUNTIME = Object.freeze({
  name: "Codex CLI",
  version: HARNESS_VERSION,
  model: DEFAULT_MODEL,
  reasoningEffort: REASONING_EFFORT,
  provider: "chatgpt-subscription",
});

export const setupErrors = Object.freeze({
  MISSING_CREDENTIAL: "请在仓库根目录运行 npm run codex:login，使用 ChatGPT 订阅账户登录本项目的 Codex CLI。",
  CONFIG_INVALID: "本项目的 Codex CLI 配置不可用，请检查独立登录目录。",
  HARNESS_NOT_INSTALLED: "未找到本项目的 Codex CLI，请在仓库根目录运行 npm ci。",
  HARNESS_VERSION_MISMATCH: "Codex CLI 版本与本项目不匹配，请在仓库根目录运行 npm ci。",
});

// No credentials, account info, environment overrides or local paths reach the UI.
export async function loadAnalysisConfiguration({ checkLogin = checkCodexLoginAsync } = {}) {
  try {
    await checkLogin();
    return {
      configured: true,
      credentialSource: CODEX_RUNTIME.provider,
      runtime: CODEX_RUNTIME,
      setupMessage: "本项目的 Codex CLI 已登录，分析会使用 ChatGPT 订阅额度。",
    };
  } catch (error) {
    const code = Object.hasOwn(setupErrors, error?.code) ? error.code : "CONFIG_INVALID";
    const unavailable = code === "HARNESS_NOT_INSTALLED" || code === "HARNESS_VERSION_MISMATCH";
    return {
      configured: false,
      code,
      runtime: unavailable ? { ...CODEX_RUNTIME, version: null } : CODEX_RUNTIME,
      setupMessage: setupErrors[code],
    };
  }
}

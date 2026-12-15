import { spawnSync } from "node:child_process";
import { codexRuntime, checkCodexLogin, cliFlags, cliOptions, DEFAULT_MODEL, REASONING_EFFORT } from "./lib/codex-home.mjs";

try {
  const command = process.argv[2];
  if (command === "login") {
    const runtime = codexRuntime({ create: true });
    const child = spawnSync(process.execPath, [runtime.cliPath, "login", ...cliFlags],
      { ...cliOptions(runtime), stdio: "inherit" });
    if (child.status !== 0) throw new Error("LOGIN_FAILED");
  } else if (command !== "status") throw new Error("INVALID_COMMAND");
  const { version } = checkCodexLogin();
  console.log(`Codex CLI ${version} · ChatGPT 已登录 · 项目配置 ${DEFAULT_MODEL} / ${REASONING_EFFORT}`);
} catch (error) {
  console.error(error.code === "MISSING_CREDENTIAL" ? "项目尚未登录 ChatGPT。请在仓库根目录运行 npm run codex:login。"
    : `Codex CLI 检查失败（${error.code ?? "LOGIN_FAILED"}）。`);
  process.exitCode = 1;
}

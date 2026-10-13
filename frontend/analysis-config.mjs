import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { parseDocument } from "yaml";
import {
  HARNESS_VERSION,
  DEFAULT_MODEL,
  SUPPORTED_MODELS,
} from "./harness/runner.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export { HARNESS_VERSION };

async function smallFile(path, limit = 1024 * 1024) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error("CONFIG_INVALID");
  return readFile(path, "utf8");
}

// Secrets remain backend-only. Only the requested provider reference is resolved.
export async function loadAnalysisConfiguration({
  env = process.env,
  home = homedir(),
  directory = root,
} = {}) {
  let local = {};
  try {
    local = parseEnv(await smallFile(join(directory, ".env.local"), 64 * 1024));
  } catch (error) {
    if (error.code !== "ENOENT")
      return {
        configured: false,
        code: "CONFIG_INVALID",
        setupMessage: "无法读取 frontend/.env.local，请检查本机配置。",
      };
  }
  let apiKey = env.DEEPSEEK_API_KEY?.trim();
  let credentialSource = apiKey ? "environment" : null;
  const dshHome = env.DSH_HOME || join(home, ".dsh");
  if (!apiKey) {
    try {
      const path = join(dshHome, ".credentials.yaml");
      const info = await stat(path);
      if (process.platform !== "win32" && info.mode & 0o077)
        throw new Error("CONFIG_INVALID");
      const doc = parseDocument(await smallFile(path), {
        prettyErrors: false,
        uniqueKeys: true,
      });
      if (doc.errors.length) throw new Error("CONFIG_INVALID");
      const data = doc.toJS();
      const value =
        data?.version === 1 ? data.refs?.DEEPSEEK_API_KEY : undefined;
      if (typeof value === "string" && value.trim()) {
        apiKey = value.trim();
        credentialSource = "harness-store";
      }
    } catch (error) {
      if (error.code !== "ENOENT")
        return {
          configured: false,
          code: "CONFIG_INVALID",
          setupMessage:
            "Harness 凭据文件格式或权限不正确，请在本机 Harness 设置中检查。",
        };
    }
  }
  if (!apiKey && local.DEEPSEEK_API_KEY?.trim()) {
    apiKey = local.DEEPSEEK_API_KEY.trim();
    credentialSource = "local-env";
  }
  const model =
    env.LUNHUI_DEEPSEEK_MODEL || local.LUNHUI_DEEPSEEK_MODEL || DEFAULT_MODEL;
  if (!SUPPORTED_MODELS.includes(model))
    return {
      configured: false,
      code: "CONFIG_INVALID",
      setupMessage: `LUNHUI_DEEPSEEK_MODEL 仅支持 ${SUPPORTED_MODELS.join("、")}。`,
    };
  let cliPath, version;
  try {
    const manifestPath = require.resolve("@deepseek-ai/dsh/package.json");
    const manifest = JSON.parse(await smallFile(manifestPath));
    version = manifest.version;
    cliPath = join(dirname(manifestPath), "lib/bin.js");
    await stat(cliPath);
  } catch {
    /* A missing dependency is a visible setup state. */
  }
  const runtime = {
    name: "DeepSeek Harness",
    version: version || null,
    model,
    provider: "deepseek-official",
  };
  if (version !== HARNESS_VERSION)
    return {
      configured: false,
      runtime,
      code: "HARNESS_UNAVAILABLE",
      setupMessage: `请在 frontend 运行 npm ci，安装固定版本 Harness ${HARNESS_VERSION}。`,
    };
  if (!apiKey)
    return {
      configured: false,
      runtime,
      code: "MISSING_CREDENTIAL",
      setupMessage:
        "在本机 Harness 设置中配置 DeepSeek API Key，或在 frontend/.env.local 设置 DEEPSEEK_API_KEY；无需在聊天或网页中粘贴密钥。",
    };
  return {
    configured: true,
    apiKey,
    credentialSource,
    cliPath,
    runtime,
    setupMessage: "已配置官方 Harness，可使用当前真实行情运行一轮只读分析。",
  };
}

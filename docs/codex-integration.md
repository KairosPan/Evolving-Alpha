# Codex CLI 接入说明

研究任务统一使用仓库根目录安装的 `@openai/codex@0.177.4`。模型为 `gpt-6.3-astra`，推理强度为 `ultra`。通过 [ChatGPT 登录](https://learn.chatgpt.com/docs/auth)使用订阅额度。模型不可用、账户类型不符或服务改路由时，本轮失败，不切换模型、API Key 或旧运行时。

## 安装与登录

在仓库根目录使用 Node.js 22.18 以上版本。

```sh
npm ci
npm --prefix frontend ci
npm --prefix apps/research-worker ci
npm run codex:status
```

未登录时运行 `npm run codex:login`，在浏览器完成 ChatGPT 授权，再运行 `npm run codex:status`。状态检查不向模型发送任务。已有工作台常驻服务时按[工作台说明](../frontend/README.md)重启该服务，不同时启动第二个实例。

## 桌面版隔离

- [登录与配置模块](../apps/research-worker/lib/codex-home.mjs)按仓库相对位置查找锁定的 npm 包，不搜索全局 PATH 或调用桌面版附带的程序。CLI 进程的工作目录、`HOME` 和 `CODEX_HOME` 均为 `~/.local/share/evolving-alpha/codex`。这里的 `~` 指运行项目的本机用户主目录。
- 项目目录权限为 0700。凭据由 CLI 在该目录下以文件方式管理。不要复制、链接或提交 `auth.json`，也不要在这个专用目录放置个人配置、指令或钩子。目录或凭据为符号链接、凭据为硬链接、权限过宽时拒绝启动。
- 子进程只接收固定路径、语言和专用目录变量。父进程的 API Key、桌面会话标识、管道、代理和自定义服务地址不会透传。登录强制使用 ChatGPT，发送任务前再核对进程实际使用的目录和账号类型。
- 项目与桌面版使用同一账户时仍共用账户额度。进化账本的 `costCny = 0` 仅表示本项目没有按 API Key 计费的新增支出。订阅费、可用额度和账户侧的其他计费不由这个字段衡量。

## 任务和权限

[共享运行时](../apps/research-worker/lib/codex-runtime.mjs)为每轮任务启动一个新的 `codex app-server --listen stdio://`，通过 [App Server 协议](https://learn.chatgpt.com/docs/app-server)注册该角色的工具。线程为临时线程，使用只读沙箱，禁用环境访问、联网搜索、shell、插件、记忆及子代理。模型请求仍需连接 OpenAI。宿主只处理注册过的业务工具调用，拒绝权限申请、其他工具或提交后的新调用。工具的输入和输出在项目中校验。

| 入口 | 如何启动 | 允许提交 | 单轮上限 |
|---|---|---|---|
| [行情分析](../frontend/harness/README.md) | 工作台「进化」中的「AI 分析」 | 带证据引用的 WATCH / WAIT 报告 | 8 个响应，10 次工具调用，含行情采集共 180 秒 |
| [题材归线](../frontend/README.md#收盘后自动复盘) | 保留工作台原有的自动调度和重试 | 候选归类、合并及改名 | 8 个响应，10 次工具调用，180 秒 |
| [谁是龙头的答案](../frontend/harness/README.md#谁是龙头的答案) | 收盘后自动（第二部分接上） | 每条线一份带编号依据的答案 | 8 个响应，10 次工具调用，180 秒 |
| [预案](../frontend/harness/README.md) | 工作台每天四轮（盘后、盘前、竞价、午间） | 经契约和证据校验的一份预案 | 8 个响应，10 次工具调用，每个响应 32,768 个输出 token，最多 600 秒且不过这一轮的截止 |
| [提案](../apps/research-worker/proposer/SPIKE.md) | 引擎显式启用 `--live-proposer` | 经契约验证的草稿或空数组 | 8 个响应，16 次工具调用，300 秒 |
| [复核](../apps/research-worker/reviewer/README.md) | 引擎显式启用 `--live-agent`，或复核子命令的 `--live` | 每个信号一条确认或否决意见 | 按配置，默认 4 个响应，6 次工具调用，300 秒 |

归线默认开启，每个北京时间自然日最多 8 轮，盘中最多 3 轮，重试也计入。设置 `LUNHUI_LINES_MODEL=off` 可在启动工作台时关闭。引擎的签字、预算和重复运行检查继续生效。已有账本切换预设需使用 `repin` 或评审配置提案，详见[进化运行手册](evolution-runbook.md)。历史报告与录制继续按原模型展示和回放。

## 完成判定与诊断

收到有效提交后先保存在内存中，等待 `turn/completed` 确认成功且 CLI 正常退出。取消、超时、模型改路由、越权或超限都会使本轮提交失效。CLI 最后的简短回复也计入模型响应数。用量来自 `thread/tokenUsage/updated`，输入按缓存命中和未命中分开，推理量包含在输出中。线程报告的是配置的模型，无法据此确认服务端不可变的模型版本，因此进化记录的 `responseModels` 保持为空。

CLI 在响应结束后报告用量。若单次响应报告的输出超过 8,192 个 token（预案那一轮是 32,768，共享运行时允许一轮自己设到 32,768 为止），宿主会拒绝整轮结果。该检查无法提前截断服务端生成，实际额度消耗以账户记录为准。

工作台和 worker 的运行目录保留冻结输入、有效结构化输出、筛选后的事件和计数。原始模型消息、工具参数及 CLI 标准错误不会进入这些事件。CLI 自身的登录状态、缓存与诊断库位于专用目录。不要对外分享该目录。

## 验证

在根目录执行 `npm run typecheck`、`npm test`、`npm --prefix apps/research-worker test`、`npm --prefix frontend run check` 和 `npm --prefix frontend test`。这些检查不需要订阅登录。共享层测试在临时目录用离线进程模拟 CLI 协议，覆盖错误身份、模型切换、工具权限、取消、预算和日志脱敏。

2026-12-15 在本机另行使用独立的 ChatGPT 登录和合成输入完成四条真实模型调用。行情分析提交 WAIT，归线覆盖一条候选，复核覆盖两个合成信号，提案按数量上限为零提交空数组。验收仅覆盖调用和校验链路，未改动真实进化账本，也不对交易效果作判断。

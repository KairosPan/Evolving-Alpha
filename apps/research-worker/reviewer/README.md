# 信号复核与 Codex CLI

复核员逐一检查冻结快照中的信号。安装、独立订阅登录和测试方法见[提案入口说明](../proposer/SPIKE.md)。

在仓库根目录计算复核预设哈希，或对一份快照执行复核。

```sh
node apps/research-worker/reviewer/cli.mjs --preset-hash --config configs/agent/reviewer-v1.json
node apps/research-worker/reviewer/cli.mjs --snapshot <snapshot.json> --config configs/agent/reviewer-v1.json --run-dir <new-directory>
```

计算哈希不启动 Codex。非空复核批次会使用 ChatGPT 订阅额度。

## 配置与边界

- 配置遵守 [agent-config.schema.json](../../../contracts/agent-config.schema.json)。执行时只接受 `requestedModel` 为 `gpt-6.3-astra` 且 `reasoningEffort` 为 `ultra` 的配置。不读取模型覆盖环境变量，也不接受 `--model`。
- 固定复核规则排在最前，再依次加入 `systemPrompt` 和各段 `sections[].text`。行情、打法标题、备注和来源都只作为待核实数据。
- 工具由 `config.tools` 从 `read_review_batch`、`read_playbook_specs`、`submit_reviews` 中选择，必须包含提交工具。`maxSteps` 和 `maxToolCalls` 分别限制模型步骤和工具调用，最高为 8 和 16。整轮限时 300 秒。
- `submit_reviews` 接收 JSON 数组字符串，每个批次信号恰好出现一次。每项包含 `signalId`、`action` 和 `reason`。动作限于 `CONFIRM` 或 `VETO`，理由最多 200 个 Unicode 码点。结果按批次顺序排列，仅保存这三个字段。校验规则与引擎 [validateReviews](../../../packages/evolution/src/agent-port.ts) 交叉测试。
- 通过校验后，复核结果先暂存在内存中。只有运行时确认整轮成功才会接纳提交。空批次直接生成空数组和零用量记录，不检查登录，也不启动 Codex。

## 记录与退出码

| 文件 | 内容 |
|---|---|
| `input.json`、`config.json` | 冻结快照和复核配置 |
| `reviews.json` | 有效复核结果，未提交或失败时为 `[]` |
| `run.json` | 账本记录，包含角色、输入哈希、预设哈希、版本、模型、用量、结论与输出哈希。worker 留空 `costCny`，由引擎按订阅规则记账 |
| `worker.json` | 配置哈希、完成状态、固定诊断码、用量完整性、步骤和工具调用计数。空批次标记 `NOT_STARTED` |
| `events.json`、`metrics.json` | Codex 运行时生成的筛选事件与计数，未启动时可缺省 |

退出码 0 表示已记录 `SUBMITTED` 或 `NO_SUBMISSION`。退出码 1 表示已记录 `ERROR`，包括缺少项目登录、超时或预算超限。退出码 2 表示运行被拒绝或记录未完成。调用方只接纳 0 和 1 对应的完整记录。

## 预设哈希

[reviewerPresetHashOf](../lib/preset-hash.mjs) 使用 `SHA-256(JSON.stringify([["agentConfigHash", h], [name, text], …]))`。其中 `h` 为规范化配置的 SHA-256。其余内容依次为复核入口、工具和指令、共享记录模块、独立登录模块、Codex 运行模块及复核配置契约。任何一项改变都会产生新的预设哈希。

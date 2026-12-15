# 进化提案与 Codex CLI

提案和[信号复核](../reviewer/README.md)共用仓库根目录安装的 Codex CLI。运行时固定为 `gpt-6.3-astra` 和 `ultra` 推理强度。两者共用本项目的 ChatGPT 订阅登录，登录目录为 `~/.local/share/evolving-alpha/codex`，与桌面版分开。无需提供 API Key。

在仓库根目录安装依赖，检查独立登录状态。只有在尚未登录时才需要执行登录命令。

```sh
npm ci
npm --prefix apps/research-worker ci
npm run codex:status
npm run codex:login
```

## 运行提案

```sh
node apps/research-worker/proposer/cli.mjs --preset-hash
node apps/research-worker/proposer/cli.mjs --input <bundle.json> --run-dir <new-directory>
```

第一条命令离线计算预设哈希。第二条会使用订阅额度。输入必须为引擎冻结的 `proposer-input/1`，其中的 `requestedModel` 和 `presetHash` 必须与本次运行一致。如指定 `--model`，只接受 `gpt-6.3-astra`。

预设迁移后，检查已有账本的提案模型和哈希。需要切换的账本请通过引擎的 `repin` 命令显式指定 `--model gpt-6.3-astra`，保留既有记录和原始哈希。

## 提案范围与记录

- 提案者最多运行 8 步，调用工具 16 次，整轮限时 300 秒。
- `read_visible_view`、`read_catalog` 和 `read_recent_proposals` 返回冻结视图、目录和近期提案。可用 `search_archive` 检索裁决记录，用 `read_passages` 读取本轮允许引用的段落。
- `submit_proposals` 接收 JSON 数组字符串。通过草稿契约、数量上限和段落引用检查后，宿主在内存中暂存一次。空数组表示没有足够证据提出新假设。
- 只有 Codex 确认整轮成功且提交状态一致，才会写入有效 `drafts.json` 和输出哈希。若提交后断线或超时，输出为 `[]`，`run.json` 记录 `ERROR`，`outputHash` 为空。
- 新运行目录权限为 `0700`，记录文件为 `0600`。目录保留输入、草稿、`run.json` 和 `worker.json`。运行时仅记录筛选过的事件和计数，具体见 [复核记录](../reviewer/README.md)。
- 退出码 0 对应 `SUBMITTED` 或 `NO_SUBMISSION`，1 对应有记录的 `ERROR`，2 表示拒绝运行或记录未完成。既有运行目录不可复用。

## 可复现性

引擎和 worker 调用同一份 [preset-hash.mjs](../lib/preset-hash.mjs)。`PRESET_FILE_PATHS` 依次包含提案入口、工具与指令、共用记录和 Codex 运行模块、规则书段落、两份提案契约。预设哈希是按此顺序对 `JSON.stringify([[name, text], …])` 计算的 SHA-256。安装目录和登录信息均不参与哈希。

离线测试通过 `npm --prefix apps/research-worker test` 运行，使用临时用户目录和模拟轮次。

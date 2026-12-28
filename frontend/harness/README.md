# 轮回工作台的 Codex CLI 适配器

在仓库根目录运行 `npm ci`，再用 `npm run codex:login` 登录 ChatGPT 订阅账户。`npm run codex:status` 只检查本项目的登录。模型固定为 `gpt-6.3-astra`，推理强度为 `ultra`。未登录或配置不符合隔离要求时停止，不读取 API Key，也不借用桌面版登录。

[共享运行时](../../apps/research-worker/lib/codex-runtime.mjs) 通过标准输入输出启动项目锁定的 `codex app-server`，使用独立的 `~/.local/share/evolving-alpha/codex`。工作台保留每一轮的冻结证据和经过校验的结果。运行目录中不存放登录信息。前端与模型没有任意文件名或命令参数入口。

## 单轮分析

`runHarnessAnalysis({ snapshot, context, signal, onEvent, onWorkerStarted, runDirectory })` 要求提供新的私有目录。宿主将行情与 `buildAnalysisContext` 的证据分别写入 `snapshot.json` 和 `context.json`。历史研究仅包含截止研究日期的历史日线，不向模型提供后来的报价。

| 工具 | 约束 |
|---|---|
| `read_market_snapshot` | 只返回本轮冻结行情 |
| `read_strategy_context` | 返回可引用证据、策略限制、输出格式、核对提示和示例 |
| `submit_analysis` | 接收一个 JSON 字符串，检查证券、引用、时间口径和只读研究范围 |

策略工具提供同一证据中最近最多 8 对相邻可用收盘记录的涨跌计算，保留原证据编号和复权口径。它不补缺失日期，也不证明交易日连续。模型需区分前收与收盘、区间净变化与逐日趋势、历史事实与未来假设。校验错误会反馈给模型以便有限次修正。结构与引用校验仍需配合人工事实核对。

## 题材归线

`runHarnessLines({ evidence, signal, onEvent, runDirectory })` 接收 `buildNamingEvidence` 生成的证据，单独写入 `evidence.json`。自动触发条件、开关与每日上限见[工作台说明](../README.md#收盘后自动复盘)。

| 工具 | 约束 |
|---|---|
| `read_lines_evidence` | 返回本轮候选线、已有线和相关消息的冻结副本 |
| `read_lines_rules` | 返回归线规则、格式要求及根据实际候选编号生成的示例 |
| `submit_lines` | 接收一个 JSON 字符串，检查证据引用和命名限制，拒绝照搬示例理由 |

## 谁是龙头的答案

`runHarnessAnswer({ evidence, signal, onEvent, runDirectory })` 接收 `buildAnswerEvidence` 生成的证据。只有可枚举的 JSON 写入 `evidence.json` 并给模型；不可枚举的 `hidden`（短号对应的真实编号）留在调用方，工具内核对和宿主复核都用调用方的原对象。

| 工具 | 约束 |
|---|---|
| `read_answer_evidence` | 返回本轮冻结的股票、逐日表、事件、起爆日候选和消息 |
| `read_answer_rules` | 返回回答格式、判法、规矩及用本轮第一只股票和一个事件造的格式示例 |
| `submit_answer` | 接收一个 JSON 字符串，按 SCHEMA / REFERENCE / TEXT / RULE 核对，拒绝照搬示例的占位句 |

## 校验、取消与留档

- 每轮先读取两个不同的只读工具，才能提交。提交通过后，宿主拒绝进一步调用。工具只使用本轮输入。行情名称、消息正文和其他外部文本均按数据处理。
- 一轮最多 8 个模型响应、10 次工具调用，截止时间最多 180 秒，每个响应最多 8192 个输出 token。预案和答案这两种轮次例外，不设这些上限（`uncapped`，2026-12-24 起预案，2026-12-27 起答案）：只给它离截止还剩的时间，响应几次、每次写多长、调几次工具都不限；2026-12-21 写带条件的买时，一次响应约 11000 个输出 token、用了约 330 秒，按上限整轮作废过。只留两道保险，防打转和坏掉的命令行工具：100 次响应、200 次工具调用。8 是共享运行时收的上限：这个模型经 CLI 的 `exec` 取工具结果，一次响应默认只给约一万 token，证据大了要分几次读，交完之后的收尾回复也算一次（2026-12-16 一条 38 KB 的线读了五次，第六次提交、第七次收尾，按当时的 6 次整轮作废）。宿主在指令末尾告诉模型在脚本第一行写 `// @exec: {"max_output_tokens": 80000}` 一次读完，同一条线降到四次。单轮分析由服务预留 20 秒给行情采集等操作。服务在发送任务前等待 `onWorkerStarted({ pid })` 持久化进程锁，失败时不释放任务。
- 每轮输入合计最多 256 KiB（预案 500 KiB，读取时那一行写 131072），格式化输出最多 32 KiB。私有目录权限为 0700，文件为 0600。宿主先在内存暂存已通过工具校验的回答，收到完成确认、复核预算，并用调用方的证据再次校验后才生成 `analysis.json` 或 `output.json`。中断、超时或提交缺失均不能产生可用报告。
- `harness.json` 记录模型、推理强度、版本、会话标识、时间与计数。共享运行时写入脱敏的 `events.json` 与 `metrics.json`。工作台不会把原始推理、工具参数或 CLI 诊断全文写进进度或报告。

在 `frontend/` 运行 `node --test harness/*.test.mjs`。测试使用注入的离线执行器，直接调用生产工具并验证拒绝、预算和落盘逻辑，不使用订阅额度。

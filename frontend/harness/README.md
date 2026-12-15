# 轮回只读 Harness 适配器

通过 [DeepSeek 官方 Harness](https://www.deepseek.com/en/harness/) 的 `@deepseek-ai/dsh@0.2.0-rc.2` 启动器运行。本目录没有实现或代替模型 API 客户端：官方 `dsh-llm-deepseek-api-key`、`dsh-agent-loop`、`dsh-tools` 和 `dsh-headless` 执行实际模型循环。模型默认 `deepseek-flash`，模型请求发送到固定官方 Messages API 根地址。

`runHarnessAnalysis({snapshot, context, apiKey, signal, onEvent, runDirectory})` 创建独占私有目录，调用 `dsh --profile lunhui-analysis --json -`，返回独立校验后的 `analysis`、版本/模型/会话/计数 `harness`、安全事件 `events` 和本地 artifact 路径。`context` 由上层 `buildAnalysisContext` 产生；`runDirectory` 必须尚不存在。该函数不获取密钥、不请求行情，也不会恢复既有会话。

可选 `onWorkerStarted({pid})` 必须完成后才向子进程释放模型任务，供服务持久化进程锁；回调拒绝时终止子进程并返回 `STORAGE_FAILED`，不开始模型分析。

配置使用官方 [profile patch 扩展机制](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/boot/app-boot)，从空 tree 组合最少服务。实现以本机 npm rc.2 发布物源码核实，主分支文档可能领先于此版本。

| 工具 | 输入和权限 |
|---|---|
| `read_market_snapshot` | 只读本轮冻结行情；无参数、无网络 |
| `read_strategy_context` | 只读本轮证据、来源时间、轮回策略限制、完整输出 schema/hint |
| `submit_analysis` | 接收 JSON 字符串；独立验证后只写固定分析文件，并用官方 `concludeTurn()` 结束本轮 |

事实核对提示要求每个数字和日期可回溯、逐日核对趋势、准确解释“前收”，并区分历史事实与待验证假设。策略工具额外返回同一证据内最近最多 8 对相邻可用收盘记录的确定性涨跌计算，保留复权口径和来源 evidence ID；明确不验证交易日连续性，不补日期或价格，也不改变原 context、snapshotId 或契约。提示与算术辅助能减少措辞错误，不能保证模型自由文本的全部事实正确。

策略工具提供经同一校验器验证、引用本轮首条证据的最小格式示例，明确要求重写而非照抄。提交失败向模型返回字段级错误与固定修复提示；本地 metrics 最多保留 10 条固定分类 `SCHEMA/REFERENCE/TIME_SCOPE/UNSUPPORTED_SCOPE/EXECUTION_CONTENT/BYTE_LIMIT/OTHER`，不保存失败报告正文或错误原文。

独立 `DSH_HOME` 不加载用户 profile、settings 或全局 credentials。密钥只随子进程环境传递，不写入参数、配置或 artifact。环境不继承代理、自定义 API 地址、`NODE_OPTIONS` 等变量。明确不加载 base bundle、shell、MCP、插件管理、交易接口、遥测、session log 上传、package inventory 上传。三个工具无用户可选路径，模型无法发起额外网络请求；这是一份严格减少能力的工具配置，不是操作系统级恶意插件沙箱。

上限为 6 个模型 step、10 次工具调用、每次响应 8192 token、总时限最多 180 秒。provider 重试设为 0；没有后台定时器或自动重跑。成功提交结束本轮，无额外润色调用。外部服务负责请求排队、行情采集和开始/取消操作。

只保留冻结输入、结构化分析、预算计数和经过白名单投影的事件。原始 reasoning、模型自由文本、工具输入/结果流和 provider stderr 不进入 UI 事件或磁盘日志。官方会话仅在本轮进程内存中，未加载 session persistence 或上传插件。取消/超时终止进程；没有有效提交或没有官方完成事件时，不返回成功报告。

## 给线起名的一套工具

`runHarnessLines({evidence, apiKey, signal, onEvent, runDirectory})` 用同一个官方启动器跑另一份 profile `lunhui-lines`（`lines.patch.yml` + `lines-plugin.mjs`），给涨停池里的候选线起名或归线。`evidence` 是 `buildNamingEvidence`（`../line-naming.mjs`）冻结好的证据，原文写进私有目录的 `evidence.json`；返回经 `validateNaming` 再核一遍的 `output`、`harness`（版本、模型、步数、工具调用数）、安全事件 `events` 和 `artifacts.directory`。失败的 code 和分析那套相同，回答不合格是 `INVALID_ANALYSIS`。

| 工具 | 读什么、做什么 |
|---|---|
| `read_lines_evidence` | 只读本轮冻结的证据（`evidence.json` 原文）；无参数 |
| `read_lines_rules` | 只读 `evidence.rules`、`NAMING_HINT` 和一个格式示例；无参数 |
| `submit_lines` | 接收 JSON 字符串；`validateNaming` 通过才写 `output.json` 并用 `concludeTurn()` 结束本轮；不通过把 `[SCHEMA/REFERENCE/TEXT] 原因` 回给模型 |

格式示例用本轮证据里的第一条候选线拼出来（判成 `generic`），里面的编号都是证据里真有的；它的理由是 `EXAMPLE_WHY`（`line-naming.mjs`），`validateNaming` 拒收任何带这句理由的回答（插件和宿主复核都拒），所以只有一条候选线时照抄也过不了。证据里一条候选线都没有时，示例是三个空数组。

预算和分析那套一样：6 个模型 step、10 次工具调用、最多 180 秒；没读过两只读工具不许提交，提交过后什么工具都不能再调。metrics 只记计数和拒绝的类别，不记回答原文。隔离方式也一样：独占的私有目录、独立 `DSH_HOME`、密钥只走子进程环境，profile 里没有 shell、MCP、插件管理和上传；事件只放行这三只工具的名字。两套的建目录、起子进程、收事件、超时和取消在 `runner.mjs` 里是同一段代码。

验证：

```sh
node --test harness/runner.test.mjs harness/lines-runner.test.mjs
```

测试包括官方 launcher 无凭据启动、真实插件注册、目录复用拒绝、证据/结构拒绝、提交结束本轮、事件脱敏、模型步骤预算和预取消。无凭据烟测在 provider 发网络请求前失败，不产生模型调用。正式真实行情运行由应用服务提供密钥并发起；测试夹具不冒充真实行情。

# W2 · dsh 运行时基石(L2)设计

**决策背景(2026-08-29,用户拍板)**:dsh 从"降级引擎"升回**基石**,取 L2 档——
**agent 的每一次 live 决策真正跑在 dsh headless session 里**;youzi 保持领域真相
与工具面,youzi_web 保持唯一门面。L3(Refiner/北极星编排进 dsh)明确不做。

## 1. 目标 / 非目标

**目标**
1. live 决策 act 半环可经 **Python SDK**(`deepseek-harness-sdk`)在 headless dsh
   session 内完成:youzi 驱动 turn,dsh 是执行体("stdout belongs to the SDK
   protocol and turns are driven by the SDK")。
2. youzi 只读工具面三桥挂进 dsh:已有 `youzi-market`,新增 `youzi-harness`
   (H 技能/纪律/记忆/周期/相位透镜)与 `youzi-ops`(冻结账户上下文)。
3. **会话级 as-of 防火墙**:`YOUZI_AS_OF` 带外注入桥进程,任何工具调用不可见
   > as_of 的数据(落地"as_of 游标归 server 带外"的既定 checklist 项)。
4. `live.db` 记 `engine`(direct|dsh)与 `session_ref`;session JSONL 成为决策的
   原生审计层,配 `dsh-llm-replay`(`next` tag,已证实存在)可无 key 重放。
5. **direct(直连 DeepSeek)与 dsh 两臂可切换、可同窗对比**——基石成色可度量。
6. 全部逻辑离线可测(FakeTransport / FakeSource / tmp live.db),真 dsh 只进
   手动 smoke 脚本。

**非目标**:refine 半环进 dsh;北极星编排进 dsh;任何写路径/钱路径工具;
dsh 自带 UI(youzi_web 仍是唯一门面);Python 侧注册 dsh 插件(无官方 API)。

## 2. 架构与数据流

```
LiveDecisionService.run(trade_date, strategy_version, account_id, engine)
  ├─ 冻结:GuardedSource(≤t) → MarketState/Universe;fold 账户 → account_context
  ├─ engine="direct" → LLMAgentPolicy(现状,零改动)
  └─ engine="dsh"    → DshSessionPolicy
        ├─ 渲染 prompt(复用 agent/prompt.py:冻结对象仍整体入 prompt)
        ├─ DshTransport.run_turn(system, user, env=..., session_id=...)
        │     SdkTransport: DeepSeekHarness(cordis=configs/dsh/youzi-live.cordis.yml,
        │       env={YOUZI_AS_OF, YOUZI_SNAPSHOT, YOUZI_STRATEGY, YOUZI_ACCOUNT_CTX,
        │            DEEPSEEK_API_KEY}, session_root=...)
        │       └─ dsh runtime ──dsh-mcp-client──▶ youzi_mcp.{market,harness,ops}
        │            (agent 可钻取 ≤as_of 的行情 / H 打法 / 冻结账户)
        │     └→ (final_response, session_ref)
        └─ parse.py 幻觉过滤 → DecisionPackage
  └─ AgentRun 落库(+engine, +session_ref)→ adopt/confirm/fill 全链不变
```

**推送 + 钻取模型(定案)**:冻结的 MarketState/Universe 仍渲染进 system prompt
(与 direct 臂同构,保证可比性与 parse 兼容);MCP 工具是**补充钻取**(个股 K 线、
技能详情、账户约束),全部 ≤as_of。"纯拉取"(极简 prompt、agent 全靠工具探索)
留作后续实验,不进本波。

## 3. 组件详设

### 3.1 `youzi_mcp/market.py` 收紧:会话级 as-of(改)

- 新增环境变量 `YOUZI_AS_OF`(YYYY-MM-DD,带外注入、模型不可改):
  - 未设(交互/web profile 场景)→ 行为不变(快照即上界);
  - 已设 → `_day()` 默认日 = min(快照最新日, as_of);显式 `day > as_of` →
    诚实错误(不静默钳制,错误文案报出 as_of);`get_bars` 的 `end` 同规则,
    `start` 任意早(与 GuardedSource 语义一致)。
- `ping` 返回中带 `as_of`,审计一眼可见会话上界。

### 3.2 `youzi_mcp/harness.py`(新):H 只读投影桥

- 读模型全部复用 `youzi_mcp/harness_core.py`(已存在、web 同款,零重写)。
- H 版本由 `YOUZI_STRATEGY`(`seed` | `snapshot:N`)带外钉死,进程启动时
  `load_seeds`/SnapshotStore 载入一次——**agent 无法换版本**,与 AgentRun 的
  `harness_snapshot_ref` 恒一致。
- 工具:`ping` · `skills(phase, status)` · `doctrine()` · `memory()` · `cycle()`
  · `lens(phase)`(=select_for_prompt 注入视图,所见即注入)。全只读,无 meta-tool。

### 3.3 `youzi_mcp/ops.py`(新):冻结账户上下文桥

- **不直连 live.db**(最小攻击面 + 纪律 2 延伸):`run()` 把冻结的
  `account_context` JSON 写入临时文件,路径经 `YOUZI_ACCOUNT_CTX` 注入;
  桥只读该文件。**决策与 adopt 校验看到的是同一份冻结世界。**
- 工具:`ping` · `account()`(现金/口径/持仓/异常)。文件缺失 → 诚实错误。

### 3.4 `DshSessionPolicy` + `DshTransport`(新,`youzi/agent/dsh_policy.py`)

- 实现 `DecisionPolicy` 协议(`decide(state, universe) → DecisionPackage`),
  prompt 渲染与 parse 与 `LLMAgentPolicy` 共用同一模块——两臂只差"中间那一跳"。
- `DshTransport` 协议:`run_turn(system: str, user: str, *, env: dict,
  session_id: str) -> TurnResult(final_text, session_ref)`。
  - `SdkTransport`:薄适配 `deepseek_harness.DeepSeekHarness`(**lazy import**;
    SDK `0.0.0.dev0`,一切 SDK 符号只在此文件出现,API 漂移只改这一处);
    每次决策一个子进程实例(config.env 注入带外变量),`RunResult.final_response`
    为空 → 空仓兜底(与 parse 的 malformed 语义一致);session_ref =
    `{session_root}/{session_id}.jsonl`。
  - `FakeTransport`(tests):回放预设的 final_text,记录收到的 env/prompt 供断言。
- 失败语义与现状一致:transport 抛错 → `run()` 落 `failed` AgentRun,不裸抛。

### 3.5 组合文件 `configs/dsh/youzi-live.cordis.yml`(新,repo 版本化)

- 组成:`sdk-jsonrpc-server` + `llm-deepseek` + `sessions`(JSONL)+
  `dsh-mcp-client` ×3(market/harness/ops,command=repo venv python)。
- **不含** `fs-local` / `pty` / `terminal-bash` / `persistent-bash` /
  `str-replace-editor` / `subagent`(R1:PIT parquet 与仓库文件是旁路侧信道)。
- ⚠ 零工具组合可行性 = W0 未测项⑤,升级为 **W2-0 首要侦察项**;若
  agent-spine 强制要求某些插件,fallback:挂 `sandbox-policy` 锁死到空目录
  read-only workspace(锁不死则 L2 暂缓,回报用户)。

### 3.6 `LiveDecisionService` 接线(改,最小面)

- 构造注入 `agent_factory: Callable[[harness, llm], DecisionPolicy]`(默认=现状
  `LLMAgentPolicy`;与 `inner_loop.agent_factory` 同模式)——service 不 import SDK。
- `run(..., engine: str = "direct")`:engine 选 factory;`_RecordingLLM` 审计在
  direct 臂不变,dsh 臂由 transport 返回的 session_ref 承担同职。

### 3.7 `live.db` v2 迁移(改 `youzi/store/db.py`)

- `SCHEMA_VERSION = 2`;`init_schema`:`user_version==1` → `ALTER TABLE agent_run
  ADD COLUMN engine TEXT NOT NULL DEFAULT 'direct'` + `ADD COLUMN session_ref TEXT`
  → 建表脚本照跑(幂等)→ 最后打戳 2。高于 2 仍大声拒绝。
- `AgentRun` 模型加 `engine: str = "direct"`、`session_ref: str | None`。

### 3.8 API / web(改,薄)

- `POST /api/agent-runs` body 加 `engine: Literal["direct","dsh"] = "direct"`;
  响应/详情带 `engine`+`session_ref`。dsh 未配置(无 SDK/无组合文件)时请求
  dsh 臂 → 422 诚实拒绝,不静默回落 direct。
- web 展示(策略/驾驶舱标 engine 徽章)随 ④ live 串联做,不阻塞本波。

## 4. 红线与不变量映射

| 红线/不变量 | 本设计如何守 |
|---|---|
| R1 无 bash/fs 进 dsh | 组合文件白名单只挂三只读桥;W2-0 实证零工具组合 |
| R2 真相不进 dsh 持久层 | live.db/PIT/H 全在 youzi 侧;session JSONL 仅观测投影;账户上下文单向注入(临时文件) |
| R3 北极星纯 Python | direct 臂零改动;dsh 臂只是又一个 DecisionPolicy,可拔 |
| 钱路径不进模型工具面 | 三桥零写工具;confirm/record_fill 仍只在 youzi_web 表单/API |
| ① 未来函数防火墙 | 冻结对象入 prompt + `YOUZI_AS_OF` 带外钳制一切钻取;桥内取数仍经 GuardedSource |
| ② 观测 vs 编辑 | 桥全只读,meta-tool 不暴露 |
| ⑤ 离线优先 | FakeTransport/FakeSource/tmp db;SDK/真 dsh 只在 `scripts/smoke_dsh_live.py` |

## 5. 测试策略(全离线)

- 桥:market as-of 钳制(默认日/显式越界/bars end)· harness 桥 H 版本钉死 ·
  ops 桥读冻结文件与缺失错误——MCP 壳薄,直接测 core 函数 + 少量壳测试。
- policy:FakeTransport 断言(env 含 YOUZI_AS_OF/STRATEGY/ACCOUNT_CTX;prompt 含
  冻结对象;幻觉 code 被 parse 过滤;transport 抛错 → failed run;session_ref 落库)。
- store:v1→v2 迁移(旧库升级后旧行 engine='direct';v2 幂等重连;>2 拒绝)。
- API:engine 参数、dsh 未配置 422。
- 手动:`scripts/smoke_dsh_live.py <YYYYMMDD>`(需 DEEPSEEK_API_KEY,真 SDK+桥,
  打印 final/session_ref 并跑一次 llm-replay 重放验证)。

## 6. 风险与开放问题

1. **SDK `0.0.0.dev0`、版本随 Node 主 repo 浮动**——SdkTransport 单文件隔离;
   smoke 脚本是漂移警报器。
2. **零工具组合未证**(W2-0);**SDK env → runtime → dsh-mcp-client 子进程的
   env 透传链未证**(W2-0 一并测:桥进程要拿到 YOUZI_* 才能钳制)。
3. session 格式 `SESSION_FORMAT_VERSION=0` 无兼容承诺——session_ref 按"尽力重放"
   定位,live.db 内自足审计字段(prompt_fingerprint/raw_output)不依赖它。
4. dsh 臂延迟/成本高于 direct(子进程 + 多轮工具调用)——live 单日单次可接受;
   多窗回测仍走 direct(R3)。

## 7. 波次拆解(每步全量测试绿再进下一步)

- **W2-0 侦察(半天)**:零工具组合 + env 透传链实证(dsh-playground 手动,
  不进 CI);任一失败 → 按 §3.5 fallback 或回报用户。
- **W2-1**:market 桥 as-of 收紧 + harness/ops 双新桥 + 测试。
- **W2-2**:DshSessionPolicy/DshTransport + live.db v2 迁移 + service 接线 + 测试。
- **W2-3**:API engine 参数 + `youzi-live.cordis.yml` + smoke 脚本 + 真机 E2E
  一次(手动)+ replant 文档/图零更新。

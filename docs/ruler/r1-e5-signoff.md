# E5 附录 r1-e5 签字文件

Status: TEMPLATE（尚未生成；运行 `npm run freeze-addendum-e5` 后填入哈希与字段）。
**签字栏只能由用户填写。工程侧不填、不代签、不创建签字文件。**

## 签字前 / 首次真实运行前的待办（Open items before signing / before first live agent run）

**以下事项均未决定或未完成；工程侧不替用户做决定，也不代为完成。**

- (a) **E3 / E4 的待办全部仍然有效**：
  - r1 的绝对尾部筛查已改为账户层口径（规格修订 2026-11-28），带筛查的重新校准尚未完成，见 `docs/ruler/r1-e3-signoff.md` 的 Open decision；在那之前启用提案的通过率未经校准。
  - 价目表：`r1-e4` 的 `llm.prices` 为空，须由用户按官方价目页填入 `deepseek-flash` 的价格（价目为空时 `costOf` 返回 null，`--live-agent` 拒绝运行，`LLM_NO_PRICE`）。
  - 依赖审计：联网运行 `npm --prefix apps/research-worker audit`，provider 字节路径上的 high 级公告修复后再做首次真实运行。
  - market-store 移出 git 仓库：`--live-agent`、`agent-g1 --live`、`agent-rerun --live` 都拒绝位于 git 工作树内的 store（`llm-runs` 含模型文本）。
  - DeepSeek 缓存命中 token 的口径：若 `input_tokens` 并未排除缓存命中，`costOf` 会重复计价（高估成本，向安全方向失败），需对照官方账单核对。
- (b) **E5 演练按简报的世界在固定种子上 3/7 断言不成立；20 个种子中 0 个通过全部断言。变体世界（PATHS_VARIANT）20 个中 10 个通过。**
  简报内部的矛盾（详见 `docs/calibration/drill-sweeps.md`）：
  - 第 120 天"直接写入版本"与"verify 通过"互相矛盾：verify 拒绝简报直接写入的版本（`CHAIN`，第 119 天）。
  - 预算为 0 的窗口里没有在途的挑战者：挑战者在该窗口前已被晋升或否决，"挑战者被跳过"在简报时间线上不可能发生（0/20）。
  - 零均值的打法（技能补丁）很少获得资金（240 天中有 15–162 天），资金到位时检验功效也只有约 55%。
  - 因此演练只证明了代理层机制可以运转，**不证明**代理能增值，也不证明闸门在真实数据上的功效。
- (c) **代理 G1 要等 `agent-g1` 的录制。** 左栏（有可信回放）的 `agent_patch` 每天写 `GateVerdict{G1, CONTINUE, AWAITING_RECORDINGS}`，直到运行 `evolution agent-g1 --live` 补齐挑战者在封存周快照上的复核录制（可跨多日、受日预算限制）。`daily` 不会代做。
- (d) **复核员只是 M2 决策代理的最小替身（决定 9）。** M2 落地后替换 `AgentPort` 实现；本附录对复核员的任何结论都不能直接当作 M2 决策代理的证据。

在 (a) 中的价目表、依赖审计、store 位置完成前，不得执行首次真实代理运行；(b)、(d) 是对结果可信度的前提，由用户裁定。

## 1. 冻结对象

`packages/evaluation/rulers/r1-e5.json`，字段（生成后以文件为准；值取自 `e5AddendumInitial`）：

| 字段 | 值 |
|---|---|
| id | `r1-e5` |
| parentAddendumHash | （生成后填入：`addendumHash(r1-e4)`） |
| archive（决定 5） | minCleanSealedWeeks、minReviewedSignals（生成后填入） |
| budgetOrder（决定 4） | （生成后填入） |
| unavailablePolicy（决定 3） | （生成后填入） |

- addendumHash：（生成后填入）
- 父 r1-e4 签字状态：（生成后填入）

## 决定说明（决定 1–10）

取自 E5 计划"本计划替设计做的决定"（`docs/superpowers/plans/2026-11-27-e5-agent-layer.md`）。带"签字"的是决定 4 与 5；其余是行为约定，列出供知情，可被用户推翻（推翻即改代码或改附录，并重新验证）。

1. **代理只复核本应交易的信号**：`applied` 份额大于 0 的打法、按 E0 规则入选的前 K 个；否决的名额计 0，不由后备信号递补。两个代理版本的日差只来自表态不同的信号。
2. **两段式日运行**：主段 `<D>.jsonl` 之后写代理段 `<D>.agent.jsonl`；代理层开启或有 L4 挑战者在途时，`ExecutionRef` 移到代理段。段的读取顺序：主段、代理段、人工段。
3. **现役代理调用失败**（无密钥、超时、无有效提交）：当日指令"全部否决"（`unavailablePolicy` `VETO_ALL`），该日在代理对规则的比较中记为不完整；写 `AgentUnavailable` 与 `Notice{WARN}`。
4. **预算顺序（签字）**：现役代理总是运行；其后依次是 L4 挑战者的前向复核、挑战者的归档回放复核、提案者，各自在 `canSpend` 为假时跳过。挑战者跳过的日子在其配对中记为不完整。
5. **归档是否"足够"（签字）**：对某个代理配置干净的前向封存周不少于 8 周、其中已复核信号不少于 40 个，走"有可信回放"左栏；否则走右栏。
6. **L4 的 G1**：只用干净的前向封存周，按周序前 2/3 作 `val`、后 1/3 作 `sealed`；保守成本为同一批复核结果在 `conservative` 档结算下的臂日分；没有相邻参数检验。
7. **代理配置带 `modelCutoff`**（未知为 `null`）；换成截止日更晚的模型时，截止日之前的归档对它不干净。
8. **代理层初始关闭**；第一个代理配置也必须经 `agent_patch` 过闸门（届时归档不足，走右栏）。
9. **复核员是 M2 决策代理的最小替身**，接在 `AgentPort` 后面；M2 落地后替换实现，`AgentReviewed` 的语义不变。
10. **复盘归因员不实施**：设计标为可选；若用户需要，按 E4 提案者的形制另立计划。

## 签字栏

| 项 | 内容 |
|---|---|
| 签字人 | |
| 日期 | |
| 决定 4（预算顺序）确认 | |
| 决定 5（归档阈值）确认 | |
| 首个代理配置 `configs/agent/reviewer-v1.json` 确认 | |
| 结论（签字 / 退回） | |

确认后，由用户创建 `packages/evaluation/rulers/r1-e5.signature.json`：

```json
{ "addendum": "r1-e5", "addendumHash": "<addendumHash>", "parentAddendumHash": "<r1-e4 哈希>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }
```

`loadEvolutionConfig` 要求：该文件存在、`signedBy` 非空、`addendumHash` 与 `r1-e5.json` 当前内容的哈希一致、`parentAddendumHash` 与已签字 r1-e4 的哈希一致。附录、r1-e4、r1-e3 或 r1 签字后有任何改动，签字作废。

**签字之前不得提交首个代理配置，也不得运行任何真实代理（`--live-agent`、`agent-g1 --live`、`agent-rerun --live`）。**

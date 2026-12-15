# E4 附录 r1-e4 签字文件

Status: TEMPLATE（尚未生成；运行 `npm run freeze-addendum-e4` 后填入哈希与字段）。
**签字栏与价目表只能由用户填写。工程侧不填、不代签、不创建签字文件。**

## 签字前 / 首次真实运行前的待办（Open items before signing / before first live run）

**以下事项均未决定或未完成；工程侧不替用户做决定，也不代为完成。**

- (a) **核对项目的 ChatGPT 订阅登录。** 在仓库根目录运行 `npm run codex:status`，如有需要再运行 `npm run codex:login`。
  订阅调用按项目新增 API 费用计 0 元，仍会消耗订阅额度。`llm.prices` 可保持为空，历史录制仍使用原签字价目表，保留原有 `LLM_NO_PRICE` 记录。
- (b) **依赖审计。** 联网运行 `npm audit` 和 `npm --prefix apps/research-worker audit`，修复影响真实调用的高危问题。
- (c) **market-store 移出 git 仓库。** `--live-proposer` 拒绝位于 git 工作树内的 store，以防误提交冻结证据或模型输出。
- (d) **r1 的绝对尾部筛查已改为账户层口径（规格修订 2026-11-28），带筛查的重新校准尚未完成。** 见 `docs/ruler/r1-e3-signoff.md`
  的 Open decision：`w` 的终值、真实量级下带筛查重跑 E2 与 S6、E3 演练的预注册重跑都还没做；在那之前启用提案的通过率未经校准。
- (e) **E4 演练的简报断言只在 20 个种子中的 5 个成立**（2026-11-28 尾部筛查修订后重跑；修订前为 4/20。更好者晋级 5/20；
  更差者淘汰 20/20；verify 20/20；经 `GLOBAL_OBSERVATION` 顺延 14/20，修订前 11/20）。演练的 G1 功效远低于 E2 功效表
  （验证段 150 天对 550 天）。固定种子上简报断言仍成立，未做任何调参。新筛查下启用提案通过 G1 并晋级后占住作用域，修订前出现的
  `REVIVAL_SCAN` 提案在固定种子上不再出现（20 个种子中 9 → 6 个出现）；按裁决，它从固定种子的覆盖性检查中移除，复活扫描改由
  `slow-loop.test.ts` 经 stepDay 的确定性测试覆盖。
  详见 `docs/calibration/drill-sweeps.md` 的 2026-11-28 一节。
- (f) **核对提案者预设。** 已有账本需要显式执行 `repin` 来更新模型和哈希，从下一交易日生效。旧录制用原有的 pin 重放。

在 (a)–(c) 完成前不得执行首次真实提案者运行；(d)、(e) 是对结果可信度的前提，由用户裁定。

## 1. 冻结对象

`packages/evaluation/rulers/r1-e4.json`，字段（生成后以文件为准；值取自 `e4AddendumInitial`）：

| 字段 | 值 |
|---|---|
| id | `r1-e4` |
| parentAddendumHash | （生成后填入：`addendumHash(r1-e3)`） |
| complexity | maxActivePlaybooks 8、maxLeavesPerPlaybook 10、maxPromptChars 8000 |
| duplicateWindowDays | 120 |
| llm.dailyBudgetCny | 10 |
| llm.prices | `{}`（Codex 订阅无需填写单价） |
| proposer.maxProposals | 5 |
| proposer.minDaysBetweenRuns | 3 |
| proposer.lossCluster | minCount 5、maxMean -0.02 |

- addendumHash：（生成后填入）
- 父 r1-e3 签字状态：（生成后填入）

## 决定说明（决定 1、8、9、10、11、12）

取自 E4 计划"本计划替设计做的决定"（`docs/superpowers/plans/2026-11-27-e4-full-slow-loop.md`）。带"签字"的是决定 1 与 11；其余是行为约定，列出供知情，可被用户推翻（推翻即改代码或改附录，并重新验证）。

- **决定 1（复杂度预算，签字）**：启用打法 ≤ 8，单个打法的比较叶子 ≤ 10，提示词 ≤ 8,000 字（E5 使用）。超出预算的 `predicate_add` 必须在同一 diff 中带 `removeIndex`；`playbook_activate` 超出时 `VETO`，由减法扫描腾位。
- **决定 8（给提案者的档案）**：只含算子、diff、假设、到达的闸门、结论与原因码；隐藏角色上算出的数字（G1 统计、登记后的前向统计）一律剥离。
- **决定 9（提案者触发）**：每周日运行；另有三种事件触发——可见数据上新出现的亏损聚类（同打法、同状态、同标签最近 ≥ 5 个、均值 ≤ −2%）、新的监控触发、生态位空行；两次运行至少相隔 3 个交易日。
- **决定 10（单轮上限）**：8 个模型步骤，16 次工具调用，300 秒，至多 5 个提案。单次响应报告的输出超过 8,192 token 时拒绝整轮结果。
- **决定 11（LLM 日预算，签字）**：建议 ¥10/日。预算为 0 或当日有未完成的调用记录时跳过提案。订阅消耗的额度由账户管理。
- **决定 12（服务端模型标识）**：只记录可核实的返回值，无法核实时 `responseModels` 记 `null`。

## SPIKE 结论（`apps/research-worker/proposer/SPIKE.md`）

1. 项目单独安装 Codex CLI，通过专用目录登录 ChatGPT 订阅，固定使用 `gpt-6.3-astra` 和 `ultra` 推理强度。
2. 工具只读取冻结的证据和允许引用的段落。宿主先校验提案，再确认本轮完成，最后写入有效输出。
3. 账本记录预设、模型和可用的用量统计。`costCny` 表示本项目新增 API 费用，不包含订阅费。

## 签字栏

| 项 | 内容 |
|---|---|
| 签字人 | |
| 日期 | |
| 价目表来源与取价日期 | |
| 日预算（确认或修改） | |
| 结论（签字 / 退回） | |

价目表与预算确认后，由用户创建 `packages/evaluation/rulers/r1-e4.signature.json`：

```json
{ "addendum": "r1-e4", "addendumHash": "<addendumHash>", "parentAddendumHash": "<r1-e3 哈希>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }
```

`loadEvolutionConfig` 要求：该文件存在、`signedBy` 非空、`addendumHash` 与 `r1-e4.json` 当前内容的哈希一致、`parentAddendumHash` 与已签字 r1-e3 的哈希一致。附录、r1-e3 或 r1 签字后有任何改动，签字作废。

**签字之前不得执行首次真实提案者运行。**

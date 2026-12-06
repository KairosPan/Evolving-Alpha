# E3 附录 r1-e3 签字文件

Status: TEMPLATE（尚未生成；运行 `npm run freeze-addendum` 后填入哈希与字段）。
**签字栏只能由用户填写。工程侧不填、不代签、不创建签字文件。**

## 签字前待决事项（Open decision before signing）

**这些是 r1（L0）层面的事项，工程侧不替用户做。**

尾部筛查的去留已由所有者决定（规格修订 2026-11-28，`docs/superpowers/specs/2026-11-28-tail-screen-revision.md`）：
绝对筛查改为账户层口径。打法日分先乘以单打法账户权重上限 `playbookWeightCap`（`w` = 7.5%，2026-12-04 按预注册规则定，见 `docs/calibration/w-decision.md`），其 5% 条件均值不低于
`accountTailMin`（−0.9% = 日损闸门 × 0.9），复利最大回撤不超过 `accountMaxDrawdown`（4.5% = 回撤闸门 × 0.9）。
这两个限值与本附录的 `riskPolicyVersion` 在加载时核对，配比 `shareCap` 不得超过 `w ÷ 总敞口上限`（= 0.25，G0 执行）。
旧口径（满仓日分对 −3% / 15%）在单信号标准差 6% 时否决每一个 G1，已弃用。

修订稿第 8 节第 6–14 步（顺序执行，任何一步的结果都不得作为回头改参数的理由）：

1. ~~日线回补并认证后定下 `w`~~：已完成（D1 认证 2026-12-04；`w` = 7.5%，`shareCap` = 0.25）。
2. ~~用真实量级带筛查重跑 E2 全部场景与 S6~~：已完成（`b62a73e`，全部通过，G1 alpha 0.05；`docs/calibration/r1-calibration.md`）。
3. ~~E3 合成演练按预注册方式重跑~~：已完成（预登记 `docs/superpowers/specs/2026-12-04-e3-drill-preregistration.md`，200 个种子一次跑完，全部验收项通过：`docs/calibration/e3-drill-prereg-result.md`）；`packages/evolution/test/drill-e3.test.ts` 的固定种子 todo 已退役。

r1 一变，本附录的 parentRulerHash 随之失效，需重新运行 `npm run freeze-addendum` 再签。

## 1. 冻结对象

`packages/evaluation/rulers/r1-e3.json`，字段（生成后以文件为准）：

| 字段 | 值 |
|---|---|
| id | `r1-e3` |
| parentRulerHash | （生成后填入：`rulerV1Hash(r1)`） |
| riskPolicyVersion | `risk-paper-v0`（日损闸门 1%、回撤闸门 5%、总敞口上限 30%） |
| scans.activation.minFilled | 30 |
| scans.activation.pMin | 0.6 |
| scans.revival.lastN | 20 |
| scans.revival.pMin | 0.6 |
| forwardSealedMinDays | 5 |
| minPriorDaysForObservation | 20 |

- addendumHash：（生成后填入）
- 父 r1 签字状态：（生成后填入）

## 决定说明（决定 4、6、9、10、12）

以下取自 E3 计划"本计划替设计做的决定"。只有决定 12 属于本附录的签字范围；4、6、9、10 是行为约定，列出供知情，可被用户推翻（推翻即改代码或改附录，并重新验证）。

- **决定 4（静态配比臂）**：打法 p 在状态 s 的静态份额，取 p 启用生效日那张冻结表中的自适应份额，此后不变（设计第 13.1 节"启用时刻的值"）。因日变动上限，该值最多 10%。若希望静态臂改为启用时等分，只改 `staticShares` 一处。
- **决定 6（启用的 G2）**：走"有可信回放"左栏；差异信号数等于登记后该打法入选的信号数（对手为不启用）；观察期的"上一份定义"日分恒为 0。
- **决定 9（自适应对静态的恢复）**：切到静态之后，用切换以来的日子做 `nonInferiority(static, adaptive)`，结果为 `NONINFERIOR` 即自动切回自适应。
- **决定 10（现役对现金触发）**：产生 `reason: "MONITOR"` 的新版本，所有 `active` 作用域改为 `shadow`；被替换的定义记为各作用域的上一份定义。
- **决定 12（签字）**：启用与复活扫描门槛不在 E2 的 r1 里，连同 `riskPolicyVersion`（日损 1%、回撤 5%、总敞口 30%）写入本附录，由用户签字。

## M3 接入约定

完整正文见 `packages/evolution/src/execution-port.ts` 文件头与 `packages/README.md`。要点：

- M3 实现 `PaperExecutionPort`，每日接收 `BudgetInstruction`（冻结后的各打法份额，加上入选信号 `slotShare = share / K`）。
- 手数、单票、题材、总敞口，以及日损与回撤闸门，全部由 M3 风控内核决定；配比层只给份额（设计第 3 节非目标"组合优化"）。
- 回撤高水位按 `highWaterMarkKey`（`accountId`、`rulerHash`、`riskPolicyVersion`）计。键中没有策略版本，接口也没有重置方法：晋级与回滚不能重置高水位，重置只能由人工 L0 操作在 M3 内完成。
- M3 的订单与成交写在执行账本；进化账本只写 `ExecutionRef`。
- 接入 M3 是一次 L0 变更：同时给定 `stats.divergence` 阈值并由用户签字。在此之前背离监控未武装。

## 签字栏

| 项 | 内容 |
|---|---|
| 签字人 | |
| 日期 | |
| 结论（签字 / 退回） | |

签字后，由用户创建 `packages/evaluation/rulers/r1-e3.signature.json`：

```json
{ "addendum": "r1-e3", "addendumHash": "<addendumHash>", "parentRulerHash": "<r1 哈希>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }
```

`loadEvolutionConfig` 要求：该文件存在、`signedBy` 非空、`addendumHash` 与 `r1-e3.json` 当前内容的哈希一致、`parentRulerHash` 与已签字 r1 的哈希一致。附录或 r1 签字后有任何改动，签字作废。

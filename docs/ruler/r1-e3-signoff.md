# E3 附录 r1-e3 签字文件

Status: TEMPLATE（尚未生成；运行 `npm run freeze-addendum` 后填入哈希与字段）。
**签字栏只能由用户填写。工程侧不填、不代签、不创建签字文件。**

## 签字前待决事项（Open decision before signing）

**这是 r1（L0）层面的决定，工程侧不替用户做。**

E3 合成演练（Task 13，`packages/evolution/test/drill-e3.test.ts`，当前标记为 todo）失败：绝对尾部筛查
（`cvar5 ≥ −3%`、`maxDD ≤ 15%`、r1 统计量）在单信号标准差为 6% 时否决**每一个** G1，有效打法也不例外。
校准功效表是在筛查全部 PASS 的前提下算出的，所以没有把这一否决计入功效；表中的功效因此对 G1 高估。

可选项（互斥，选定后改 r1 并重新冻结、重新签字；r1 一变，本附录的 parentRulerHash 随之失效，需重新运行
`npm run freeze-addendum` 再签）：

1. 把筛查纳入功效表校准：以真实量级下筛查的通过率重算功效表，再据此决定阈值与样本量。
2. 筛查阈值按波动率缩放（例如 cvar5、maxDD 的限值随单信号标准差伸缩）。
3. 改用相对筛查（相对现役或相对基线的恶化幅度），不再用绝对尾部限值。

在这个决定做出之前，真实运行中的 G1 很可能全部 `VETO`；"证据不足"或"全部否决"都不是系统故障，而是尺子本身的问题。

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

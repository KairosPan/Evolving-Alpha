# 尺子 r1 签字文件

Status: TEMPLATE（尚未生成冻结材料；运行 `npm run freeze-ruler -- --store <dir>` 后填入证据部分）。
**签字栏（第 5 节）只能由用户填写。**

## 1. 冻结对象

`packages/evaluation/rulers/r1.json`：`r0-draft` 的全部字段 + `parentId`、`splitHash`、`stats`（全部统计参数）、`calibrationReportSha256`。

- rulerV1Hash：（冻结后填入）
- 校准报告 sha256：（冻结后填入）
- 量级来源：（冻结后填入）

## 2. 证据

校准报告 `docs/calibration/r1-calibration.md`、功效表 `docs/calibration/r1-power-table.md`、场景通过表（冻结后填入）。

## 3. 与附录 C 的差异及理由

（冻结后填入初值与校准值的对照；每项的依据与每次尝试的指标见校准报告"校准步骤"。）

allocation.* 是 L1c 层（有版本、慢环可改，设计附录 C 表 2），此处仅供审阅，**不在签字覆盖范围内**；只有 r1.json 内的 `stats`（L0）及其余字段被冻结并由签字背书。

## 4. 已知局限

- 判定用 Newey–West 近似（固定滞后 4），不是精确的小样本分布；观察期回滚的查看从第 10 个对齐日起（第 3 节），是对此局限的已记录处理。
- 成交按日线近似（一字板不可成交、T+1、费用表 `cn-a-2015-08`），不含盘中成交细节。
- 背离监控未武装：`stats.divergence = null`，在 E5 有实盘样本之前不会触发。
- 校准只用合成数据。若第 1 节所列"量级来源"是默认值，则校准值只对默认量级成立，须在 D 层认证后用开发段参考池重估并重新校准。
- **E2 校准带筛查**：所有统计与结构场景都按第 8.6 节运行筛查（对版本对手用相对口径，对现金用账户层绝对口径；`evaluation/sim/scenarios-stat.ts`、`scenarios-struct.ts`），功效表与"全部场景通过"包含筛查的影响（尾部筛查修订稿第 8 节第 9 步）。合成世界没有离场受阻（`exitBlocked` 恒为 0），受阻份额只来自不可成交。
- **绝对尾部筛查是账户层口径（规格修订 2026-11-28，第 8.6 节）**：启用（对手为现金）时，打法日分先乘以单打法账户权重上限 `playbookWeightCap`（`w` = 7.5%，按规格第 8.6 节的预注册规则在真实量级下定，见 `docs/calibration/w-decision.md`），其 5% 条件均值不得低于 `accountTailMin`（−0.9%，日损闸门 × 0.9），复利最大回撤不得超过 `accountMaxDrawdown`（4.5%，回撤闸门 × 0.9）。加载 r1 时按 r1-e3 的 `riskPolicyVersion` 核对这两个限值与 `w ≤ 总敞口上限`，并要求配比的 `shareCap ≤ w ÷ 总敞口上限`（= 0.25）；慢环配比提案越线时 G0 以 `TOUCHES_L0` 否决；尺子修订（`revise-ruler`）遇到在用配比的 `shareCap` 超过新尺子的上限时拒绝，须先经 `allocation_config_patch` 降低；仍有在途配比提案可能经晋级（G1/G2）或回滚（观察期）带回越线配置时也拒绝，须等它结束或撤回。旧口径（满仓日分对 −3% / 15%）在每信号标准差 6% 时否决了每一次启用，已弃用。E3 演练（启用对现金的端到端路径）已按预登记在真实量级下用 200 个种子一次跑完，安全类 200/200、功效类全部在验收带内（`docs/calibration/e3-drill-prereg-result.md`）。
- **观察期 alpha 被校准降到 0.002**（初值 0.10；监控 z = 2.326）：零效应下误回滚可控，但植入每笔 −2% 负效应并强制晋级后，20 日观察期内被回滚的概率只有约 0.154（校准报告 S4）。回滚这张安全网的功效很低，晋级后的风险主要由滚动监控承担。本条只是说明，未改动任何校准值。

## 5. 签字栏

**本栏只能由用户填写。工程侧不填、不代签、不创建签字文件。**

| 项 | 内容 |
|---|---|
| 签字人 | |
| 日期 | |
| 结论（签字 / 退回） | |

签字后，由用户创建 `packages/evaluation/rulers/r1.signature.json`：

```json
{ "ruler": "r1", "rulerHash": "<第 1 节的 rulerV1Hash>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }
```

`loadSignedRuler` 要求：该文件存在、`signedBy` 非空、`rulerHash` 与 `r1.json` 当前内容的哈希完全一致。`r1.json` 在签字后若有任何改动，签字作废，需重新生成并重新签字。

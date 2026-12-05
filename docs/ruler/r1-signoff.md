# 尺子 r1 签字文件

Status: 冻结材料已生成，等待用户签字。
**签字栏（第 5 节）只能由用户填写。**

## 1. 冻结对象

`packages/evaluation/rulers/r1.json`

- **rulerV1Hash：`37f84d8245b16e422bde8eacebe1b87491d5efecad4b8c8b0cedfaf3b38237c6`**
- id：r1（父：r0-draft）；splitHash：`d8c6e40134c3700ffc926d0a8e2aea777fcf353dd300e197f3af74f0e838627e`
- 校准报告 sha256：`76dbeb282cde01b9b6d93de76a23158d22bf02f43b90d7d3bb9641fe6787bdf2`
- 功效表 sha256：`ccba00c6f2ee3cb083ba8c944bc58411182f6226a308191fc88a4513478b08ce`
- 量级来源：dev-reference-pool
- 全部字段：

```json
{
  "id": "r1",
  "slotsPerPlaybook": 2,
  "slippageBps": {
    "base": 30,
    "conservative": 60,
    "extreme": 120
  },
  "orderNotionalCny": 12500,
  "maxHoldDays": 10,
  "referenceHoldDays": 1,
  "incompleteDayMaxRatio": 0.1,
  "split": {
    "historyStart": "2024-01-02",
    "historyEnd": "2026-11-27",
    "devFraction": 0.6,
    "valFraction": 0.25,
    "embargoTradingDays": 10,
    "sealedWeekSalt": "lunhui-r0",
    "sealedWeekShare": 0.25
  },
  "bootstrap": {
    "blockLength": 5,
    "resamples": 10000,
    "seed": 20261127
  },
  "costTableId": "cn-a-2015-08",
  "parentId": "r0-draft",
  "splitHash": "d8c6e40134c3700ffc926d0a8e2aea777fcf353dd300e197f3af74f0e838627e",
  "stats": {
    "nwLag": 4,
    "g1": {
      "alpha": 0.05,
      "nwLag": 4,
      "maxExcludedRatio": 0.1,
      "stateHarmZ": 1.6448536269514722,
      "predictionDays": 10,
      "minValDays": 10,
      "predictionZ": 1.96
    },
    "g2WithReplay": {
      "mode": "WITH_REPLAY",
      "alpha": 0.05,
      "harmAlpha": 0.05,
      "checkInterval": 5,
      "minDays": 10,
      "minDiffSignals": 15,
      "maxDays": 60,
      "nwLag": 4,
      "maxExcludedRatio": 0.1
    },
    "g2NoReplay": {
      "mode": "NO_REPLAY",
      "alpha": 0.05,
      "harmAlpha": 0.05,
      "checkInterval": 5,
      "minDays": 20,
      "minDiffSignals": 0,
      "maxDays": 120,
      "nwLag": 4,
      "maxExcludedRatio": 0.1
    },
    "observation": {
      "days": 20,
      "checkInterval": 5,
      "alpha": 0.002,
      "nwLag": 4,
      "maxExcludedRatio": 0.1,
      "minLookDays": 10
    },
    "monitor": {
      "window": 60,
      "minDays": 20,
      "z": 2.326,
      "nwLag": 4
    },
    "nonInferiority": {
      "margin": 0.0005,
      "alpha": 0.05,
      "nwLag": 4,
      "maxExcludedRatio": 0.1,
      "minDays": 20
    },
    "screens": {
      "tailQ": 0.05,
      "relativeTailFactor": 1.1,
      "accountTailMin": -0.009,
      "accountMaxDrawdown": 0.045,
      "playbookWeightCap": 0.075,
      "relativeBlockedPp": 0.05,
      "absExitBlockedMax": 0.05
    },
    "rollbackAlarm": {
      "count": 3,
      "windowDays": 60
    },
    "incompleteAlarm": {
      "window": 20,
      "maxRatio": 0.1
    },
    "divergence": null,
    "trials": {
      "quarterlyBudget": 8,
      "cooldownDays": 20,
      "multiplicity": "HOLM_FIRST_STEP"
    },
    "concurrency": {
      "local": 12,
      "global": 1
    },
    "targets": {
      "falsePromotionsPerQuarterMax": 0.5,
      "monitorFalseTriggerPerArmedDayMax": 0.002
    },
    "report": {
      "blockLength": 5,
      "resamples": 2000,
      "seed": 20270101
    }
  },
  "calibrationReportSha256": "76dbeb282cde01b9b6d93de76a23158d22bf02f43b90d7d3bb9641fe6787bdf2"
}
```

## 2. 证据

校准报告：`docs/calibration/r1-calibration.md`（`allPass: true`，full 档）；功效表：`docs/calibration/r1-power-table.md`。

### 2.1 场景通过表（校准值下重跑）

| 场景 | 种子 | 重复次数 | 通过 | 指标 |
|---|---:|---:|:---:|---|
| S1 | 1000000 | 10000 | 是 | noReplayRate=0.0268; withReplayRate=0.0136; g1PassRate=0.0244; limit=0.054359; literalPromotions=0; literalReps=1000 |
| S2 | 2000000 | 2000 | 是 | P1=0.0125; P2=0.0075; P3=0.005; P4=0.004; P5=0.0035; P6=0.0025; P7=0.003; P8=0.0015; expectedFalsePerQuarter=0.474; limit=0.5; proposals=16000 |
| S3 | 3000000 | 2000 | 是 | worstMonotoneDrop=-0.018; slack=0.02; rows=24 |
| S4 | 4000000 | 2000 | 是 | rollback@0=0.035; medianDays@0=15; rollback@-0.005=0.0465; medianDays@-0.005=15; rollback@-0.01=0.0655; medianDays@-0.01=15; rollback@-0.02=0.109; medianDays@-0.02=15 |
| S5 | 5000000 | 200 | 是 | limit=0.002; proxyRate=0.001697; proxyTriggers=1638; proxyArmedDays=965177; adaptiveRate=0.001614; adaptiveTriggers=1560; adaptiveArmedDays=966614; cashRate=0.001666; cashTriggers=1609; cashArmedDays=965709; observationRate=0.00192; observationTriggers=1899; observationArmedDays=989185 |
| S6 | 6000000 | 1000 | 是 | successRate=0.932; closeWithinRate=0.963; reopenWithinRate=0.977; openAtFlipRate=0.994; closedAtSecondFlipRate=0.995; medianCloseLag=21; medianReopenLag=19; within=40; minSuccess=0.9 |
| S7 | 7000000 | 1 | 是 | rolledBack=B; rollbackEffectiveDay=115; seriesEqualAfterRollback=yes; differedWhileLive=yes |
| S8 | 8000000 | 1 | 是 | inputsAndDecisionsEqual=yes; staleDiffers=yes; wrongRelabelDetected=yes; days=100; verdict=PROMOTE; reason=BOUNDARY_CROSSED; look=20 |
| S9 | 9000000 | 1 | 是 | oneWordSignals=930; oneWordFilled=0; oneWordUnfillable=930; allDayScoresZero=yes; gateDays=120; everPromoted=no; controlPromoted=yes; finalVerdict=INSUFFICIENT; peekAborted=yes; peekLedgerLeft=no |
| S10 | 10000000 | 5000 | 是 | promote@0=0.0266; promote@0.01=0.0036; promote@-0.02=0.5328; limitNull=0.056164; limitPositive=0.05 |
| S11 | 11000000 | 2000 | 是 | promotions=0; pausedShare=1; rejects=0; insufficient=0; minPausedShare=0.95 |
| S12 | 12000000 | 1 | 是 | signals=2; sumR=0.03; days=2; sentinelTag=absent |

### 2.2 功效表

| 模式 | 每笔效应 | 每日差异信号 | 晋级概率 | 中位用时 | 拒绝（含 G1 否决） | 期满不足 |
|---|---:|---:|---:|---:|---:|---:|
| 无回放（NO_REPLAY） | 0.5% | 0.5 | 0.032 | 85 天 | 0.005 | 0.963 |
| 无回放（NO_REPLAY） | 1.0% | 0.5 | 0.050 | 85 天 | 0.004 | 0.947 |
| 无回放（NO_REPLAY） | 2.0% | 0.5 | 0.115 | 85 天 | 0.001 | 0.884 |
| 无回放（NO_REPLAY） | 3.0% | 0.5 | 0.230 | 82.5 天 | 0.001 | 0.769 |
| 无回放（NO_REPLAY） | 0.5% | 1 | 0.052 | 80 天 | 0.013 | 0.934 |
| 无回放（NO_REPLAY） | 1.0% | 1 | 0.097 | 80 天 | 0.005 | 0.897 |
| 无回放（NO_REPLAY） | 2.0% | 1 | 0.266 | 80 天 | 0.001 | 0.734 |
| 无回放（NO_REPLAY） | 3.0% | 1 | 0.514 | 75 天 | 0.001 | 0.484 |
| 无回放（NO_REPLAY） | 0.5% | 2 | 0.080 | 75 天 | 0.015 | 0.905 |
| 无回放（NO_REPLAY） | 1.0% | 2 | 0.162 | 75 天 | 0.005 | 0.833 |
| 无回放（NO_REPLAY） | 2.0% | 2 | 0.497 | 75 天 | 0.002 | 0.501 |
| 无回放（NO_REPLAY） | 3.0% | 2 | 0.821 | 65 天 | 0.002 | 0.178 |
| 有回放（WITH_REPLAY） | 0.5% | 0.5 | 0.058 | 35 天 | 0.906 | 0.035 |
| 有回放（WITH_REPLAY） | 1.0% | 0.5 | 0.170 | 35 天 | 0.736 | 0.095 |
| 有回放（WITH_REPLAY） | 2.0% | 0.5 | 0.582 | 35 天 | 0.262 | 0.157 |
| 有回放（WITH_REPLAY） | 3.0% | 0.5 | 0.819 | 35 天 | 0.036 | 0.145 |
| 有回放（WITH_REPLAY） | 0.5% | 1 | 0.111 | 20 天 | 0.849 | 0.041 |
| 有回放（WITH_REPLAY） | 1.0% | 1 | 0.359 | 20 天 | 0.549 | 0.091 |
| 有回放（WITH_REPLAY） | 2.0% | 1 | 0.797 | 20 天 | 0.088 | 0.115 |
| 有回放（WITH_REPLAY） | 3.0% | 1 | 0.887 | 20 天 | 0.037 | 0.076 |
| 有回放（WITH_REPLAY） | 0.5% | 2 | 0.165 | 15 天 | 0.772 | 0.063 |
| 有回放（WITH_REPLAY） | 1.0% | 2 | 0.539 | 15 天 | 0.345 | 0.116 |
| 有回放（WITH_REPLAY） | 2.0% | 2 | 0.804 | 15 天 | 0.102 | 0.093 |
| 有回放（WITH_REPLAY） | 3.0% | 2 | 0.853 | 15 天 | 0.093 | 0.054 |

## 3. 与附录 C 的差异及理由

下表列出与附录 C 初值不同的每一个参数。allocation.* 是 L1c 层（有版本、慢环可改，设计附录 C 表 2），此处仅供审阅，**不在签字覆盖范围内**；只有 r1.json 内的 `stats`（L0）及其余字段被冻结并由签字背书。依据与每次尝试的指标见校准报告"校准步骤"；校准流程固定，值是网格中第一个通过全部判据者。

| 参数 | 初值 | 校准值 |
|---|---|---|
| `allocation.halfLifeSignals` | 40 | 20 |
| `stats.monitor.z` | 1.6448536269514722 | 2.326 |
| `stats.observation.alpha` | 0.1 | 0.002 |

另有两项控制者裁决（校准报告开头已记）：观察期回滚从第 10 个对齐日起才可判定（`observation.minLookDays = 10`，查看日 10/15/20）；观察期 alpha 网格扩展到 0.001。代价：观察期第 10 天之前出现的坏晋级无法靠观察期回滚撤回（监控与下限仍然起作用）。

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

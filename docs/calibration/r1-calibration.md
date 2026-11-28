工程报告：合成检定，不含任何真实打法结果

# r1 统计尺子校准报告

- 档位：full（重复次数：S1=10000; S1_literal=1000; S2=2000; S3=2000; S4=2000; S5=200; S5_days=5000; S6=1000; S10=5000; S11=2000）
- 场景种子：S1=1000000; S2=2000000; S3=3000000; S4=4000000; S5=5000000; S6=6000000; S7=7000000; S8=8000000; S9=9000000; S10=10000000; S11=11000000; S12=12000000；第 i 次重复用 种子 + i。
- 校准只用合成数据；未读取任何打法结果、验证段或封存段。流程固定：S5 监控 z → S5 观察期 alpha → S1/S2 的 G1 alpha 与 NO_REPLAY alpha → S6 的 halfLifeSignals / shrinkStrength → 全部重跑。
- **本次重生成跟随 2026-11-28 尾部筛查修订**（`docs/superpowers/specs/2026-11-28-tail-screen-revision.md`）：r1 的绝对筛查改为账户层口径（`screens.accountTailMin` / `accountMaxDrawdown` / `playbookWeightCap`），配比 `shareCap` 初值由 0.50 改为 0.33。场景仍传入 `screens: PASS`、量级仍为回退值，因此本报告仍是临时的：待修订稿第 8 节第 6–11 步（日线回补并认证、定 `w`、真实量级重估、带筛查重跑 E2 全部场景与 S6、生成新功效表）完成后重算。
- **观察期网格两次扩展（事后，不是预先登记的网格）**：
  - 第 1 轮（原流程，第 5 日起即可回滚）：alpha 0.10 / 0.08 / 0.06 / 0.04 / 0.03 / 0.02 → 0.0124 / 0.0111 / 0.0098 / 0.0081 / 0.0071 / 0.0060，全部不过。
  - 控制者裁决 1：观察期回滚从第 10 个对齐日起才可判定（`observation.minLookDays = 10`，查看日 10/15/20；不改 Newey–West 与其他闸门），网格改为 0.10 / 0.05 / 0.02 / 0.01 / 0.005 → 0.00913 / 0.00672 / 0.00449 / 0.00341 / 0.00258，全部不过。
  - 控制者裁决 2：网格再向下扩展 0.003 / 0.002 / 0.001 → 0.00212（不过）/ 0.00185（通过，选定 0.002）。本报告的校准步骤即按扩展后的完整网格重跑。
- **S4 的代价**：植入每笔 −2% 的负效应并强制晋级后，20 日观察期内被回滚的概率从第 1 轮初值下的 0.539（中位第 10 日）降到现在的 0.154（中位第 15 日）。观察期已经很难抓住晋级后的退化，晋级后的风险主要由滚动监控（z = 2.326）承担。
- **名义 alpha 与实际误回滚**：观察期名义 alpha = 0.002，但零效应下每个 20 日观察期的实际误回滚率是 0.0315（S4 δ = 0）。原因是短样本（n = 10–20、滞后 4）的 Newey–West z 远比正态厚尾，O'Brien–Fleming 边界按正态给出，名义值严重低估了实际误触发；这里的 alpha 只是一个刻度旋钮，不能按字面解读。

## 发生器量级

- signalSd = 0.06，sameDayRho = 0.3，tailDf = 5
- 来源：**默认值 BASE_MAGNITUDES（回退值），不是从真实日线估计的。** D 层数据认证后，必须用开发段参考池重新估计量级（`npm run calibrate -- --profile full --store <dir>`）并重新校准；在那之前本报告的校准值只对默认量级成立。
- 未使用估计量级的原因：未给出 --store。

## 第 1 步：初值下的全部场景

| 场景 | 种子 | 重复次数 | 通过 | 指标 |
|---|---:|---:|:---:|---|
| S1 | 1000000 | 10000 | 是 | noReplayRate=0.0273; withReplayRate=0.0186; g1PassRate=0.0268; limit=0.054359; literalPromotions=0; literalReps=1000 |
| S2 | 2000000 | 2000 | **否** | P1=0.0175; P2=0.0115; P3=0.006; P4=0.005; P5=0.003; P6=0.0035; P7=0.003; P8=0.002; expectedFalsePerQuarter=0.618; limit=0.5; proposals=16000 |
| S3 | 3000000 | 2000 | 是 | worstMonotoneDrop=-0.008; slack=0.02; rows=24 |
| S4 | 4000000 | 2000 | 是 | rollback@0=0.1675; medianDays@0=10; rollback@-0.005=0.2345; medianDays@-0.005=10; rollback@-0.01=0.3115; medianDays@-0.01=10; rollback@-0.02=0.497; medianDays@-0.02=10 |
| S5 | 5000000 | 200 | **否** | limit=0.002; proxyRate=0.00463; proxyTriggers=4240; proxyArmedDays=915834; adaptiveRate=0.004635; adaptiveTriggers=4244; adaptiveArmedDays=915721; cashRate=0.004863; cashTriggers=4436; cashArmedDays=912173; observationRate=0.009126; observationTriggers=8572; observationArmedDays=939330 |
| S6 | 6000000 | 1000 | **否** | successRate=0.687; closeWithinRate=0.768; reopenWithinRate=0.913; openAtFlipRate=1; closedAtSecondFlipRate=0.976; medianCloseLag=32; medianReopenLag=24; within=40; minSuccess=0.9 |
| S7 | 7000000 | 1 | 是 | rolledBack=B; rollbackEffectiveDay=115; seriesEqualAfterRollback=yes; differedWhileLive=yes |
| S8 | 8000000 | 1 | 是 | inputsAndDecisionsEqual=yes; staleDiffers=yes; wrongRelabelDetected=yes; days=100; verdict=PROMOTE; reason=BOUNDARY_CROSSED; look=20 |
| S9 | 9000000 | 1 | 是 | oneWordSignals=930; oneWordFilled=0; oneWordUnfillable=930; allDayScoresZero=yes; gateDays=120; everPromoted=no; controlPromoted=yes; finalVerdict=INSUFFICIENT; peekAborted=yes; peekLedgerLeft=no |
| S10 | 10000000 | 5000 | 是 | promote@0=0.0262; promote@0.01=0.0006; promote@-0.02=0.7218; limitNull=0.056164; limitPositive=0.05 |
| S11 | 11000000 | 2000 | 是 | promotions=0; pausedShare=1; rejects=0; insufficient=0; minPausedShare=0.95 |
| S12 | 12000000 | 1 | 是 | signals=2; sumR=0.03; days=2; sentinelTag=absent |

## 校准步骤

| 参数 | 依据场景 | 依次尝试 | 选定 |
|---|---|---|---|
| stats.monitor.z | S5 | 1.645 → 1.96 → 2.326 | 2.326 |
| stats.observation.alpha | S5 | 0.1 → 0.05 → 0.02 → 0.01 → 0.005 → 0.003 → 0.002 | 0.002 |
| stats.g1.alpha | S1+S2 | 0.05 → 0.04 | 0.04 |
| allocation.halfLifeSignals+allocation.shrinkStrength | S6 | halfLifeSignals=40,shrinkStrength=10 → halfLifeSignals=30,shrinkStrength=10 → halfLifeSignals=20,shrinkStrength=10 | halfLifeSignals=20,shrinkStrength=10 |

每次尝试的判定指标：

- stats.monitor.z = 1.645：proxyRate=0.004628, adaptiveRate=0.004635, cashRate=0.004863（不过）
- stats.monitor.z = 1.96：proxyRate=0.002887, adaptiveRate=0.002939, cashRate=0.003036（不过）
- stats.monitor.z = 2.326：proxyRate=0.001604, adaptiveRate=0.001643, cashRate=0.001673（通过）
- stats.observation.alpha = 0.1：observationRate=0.009126, observationTriggers=8572, observationArmedDays=939330（不过）
- stats.observation.alpha = 0.05：observationRate=0.006719, observationTriggers=6438, observationArmedDays=958230（不过）
- stats.observation.alpha = 0.02：observationRate=0.004491, observationTriggers=4372, observationArmedDays=973590（不过）
- stats.observation.alpha = 0.01：observationRate=0.003406, observationTriggers=3340, observationArmedDays=980720（不过）
- stats.observation.alpha = 0.005：observationRate=0.002579, observationTriggers=2542, observationArmedDays=985755（不过）
- stats.observation.alpha = 0.003：observationRate=0.002116, observationTriggers=2091, observationArmedDays=988355（不过）
- stats.observation.alpha = 0.002：observationRate=0.001846, observationTriggers=1828, observationArmedDays=989995（通过）
- stats.g1.alpha = 0.05：withReplayRate=0.0186, literalPromotions=0, expectedFalsePerQuarter=0.618（不过）
- stats.g1.alpha = 0.04：withReplayRate=0.0143, literalPromotions=0, expectedFalsePerQuarter=0.444（通过）
- allocation.halfLifeSignals+allocation.shrinkStrength = halfLifeSignals=40,shrinkStrength=10：successRate=0.687, closeWithinRate=0.768, reopenWithinRate=0.913（不过）
- allocation.halfLifeSignals+allocation.shrinkStrength = halfLifeSignals=30,shrinkStrength=10：successRate=0.845, closeWithinRate=0.902, reopenWithinRate=0.943（不过）
- allocation.halfLifeSignals+allocation.shrinkStrength = halfLifeSignals=20,shrinkStrength=10：successRate=0.95, closeWithinRate=0.976, reopenWithinRate=0.979（通过）

## 初值与校准值的对照

| 参数 | 初值 | 校准值 |
|---|---|---|
| allocation.halfLifeSignals | 40 | 20 |
| stats.g1.alpha | 0.05 | 0.04 |
| stats.monitor.z | 1.64485362695 | 2.326 |
| stats.observation.alpha | 0.1 | 0.002 |

## 第 6 步：校准值下重跑全部十二个场景

| 场景 | 种子 | 重复次数 | 通过 | 指标 |
|---|---:|---:|:---:|---|
| S1 | 1000000 | 10000 | 是 | noReplayRate=0.0273; withReplayRate=0.0143; g1PassRate=0.0207; limit=0.054359; literalPromotions=0; literalReps=1000 |
| S2 | 2000000 | 2000 | 是 | P1=0.0125; P2=0.007; P3=0.005; P4=0.0045; P5=0.002; P6=0.003; P7=0.001; P8=0.002; expectedFalsePerQuarter=0.444; limit=0.5; proposals=16000 |
| S3 | 3000000 | 2000 | 是 | worstMonotoneDrop=-0.008; slack=0.02; rows=24 |
| S4 | 4000000 | 2000 | 是 | rollback@0=0.0315; medianDays@0=15; rollback@-0.005=0.0495; medianDays@-0.005=15; rollback@-0.01=0.074; medianDays@-0.01=15; rollback@-0.02=0.154; medianDays@-0.02=15 |
| S5 | 5000000 | 200 | 是 | limit=0.002; proxyRate=0.001604; proxyTriggers=1551; proxyArmedDays=966749; adaptiveRate=0.001643; adaptiveTriggers=1587; adaptiveArmedDays=966118; cashRate=0.001673; cashTriggers=1615; cashArmedDays=965593; observationRate=0.001846; observationTriggers=1828; observationArmedDays=989995 |
| S6 | 6000000 | 1000 | 是 | successRate=0.95; closeWithinRate=0.976; reopenWithinRate=0.979; openAtFlipRate=1; closedAtSecondFlipRate=0.992; medianCloseLag=20.5; medianReopenLag=19; within=40; minSuccess=0.9 |
| S7 | 7000000 | 1 | 是 | rolledBack=B; rollbackEffectiveDay=115; seriesEqualAfterRollback=yes; differedWhileLive=yes |
| S8 | 8000000 | 1 | 是 | inputsAndDecisionsEqual=yes; staleDiffers=yes; wrongRelabelDetected=yes; days=100; verdict=PROMOTE; reason=BOUNDARY_CROSSED; look=20 |
| S9 | 9000000 | 1 | 是 | oneWordSignals=930; oneWordFilled=0; oneWordUnfillable=930; allDayScoresZero=yes; gateDays=120; everPromoted=no; controlPromoted=yes; finalVerdict=INSUFFICIENT; peekAborted=yes; peekLedgerLeft=no |
| S10 | 10000000 | 5000 | 是 | promote@0=0.0262; promote@0.01=0.0006; promote@-0.02=0.7218; limitNull=0.056164; limitPositive=0.05 |
| S11 | 11000000 | 2000 | 是 | promotions=0; pausedShare=1; rejects=0; insufficient=0; minPausedShare=0.95 |
| S12 | 12000000 | 1 | 是 | signals=2; sumR=0.03; days=2; sentinelTag=absent |

allPass: true
